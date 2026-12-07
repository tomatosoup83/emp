/**
 * Native Web Audio API DSP chain:
 *   input -> preampGain -> [10-band Biquad EQ] -> dry/wet Reverb (ConvolverNode) -> Limiter/DRC -> output
 *
 * Completely UI-agnostic so both Copyparty desktop UI and future 10-foot TV UI
 * can read/update DSP parameters cleanly.
 */

export const EQ_BANDS = [
  { freq: 32,    label: '32',  type: 'lowshelf' },
  { freq: 64,    label: '64',  type: 'peaking' },
  { freq: 125,   label: '125', type: 'peaking' },
  { freq: 250,   label: '250', type: 'peaking' },
  { freq: 500,   label: '500', type: 'peaking' },
  { freq: 1000,  label: '1k',  type: 'peaking' },
  { freq: 2000,  label: '2k',  type: 'peaking' },
  { freq: 4000,  label: '4k',  type: 'peaking' },
  { freq: 8000,  label: '8k',  type: 'peaking' },
  { freq: 16000, label: '16k', type: 'highshelf' },
];

export const EQ_PRESETS = {
  flat:       { label: 'Flat',       preamp: 0,    bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  bass:       { label: 'Bass Boost', preamp: -2.5, bands: [5.5, 4.5, 3, 1, 0, 0, 0, 0.5, 1, 1] },
  vocal:      { label: 'Vocal',      preamp: -1.5, bands: [-2, -1.5, -0.5, 1.5, 3, 3.5, 2.5, 1, 0, -1] },
  vshape:     { label: 'V-Shape',    preamp: -2.5, bands: [4.5, 3.5, 1.5, -1, -2.5, -2, -0.5, 2, 3.5, 4.5] },
  treble:     { label: 'Treble',     preamp: -1.5, bands: [-1, -0.5, 0, 0, 0.5, 1, 2.5, 4, 5, 5.5] },
  latenight:  { label: 'Late Night', preamp: -1,   bands: [2.5, 2, 1, 0, -0.5, 0, 0.5, 1.5, 2, 1.5] },
};

export const REVERB_PRESETS = {
  room:      { label: 'Room',      decay: 0.7, preDelayMs: 8,  damping: 0.45 },
  hall:      { label: 'Hall',      decay: 2.0, preDelayMs: 20, damping: 0.35 },
  plate:     { label: 'Plate',     decay: 1.5, preDelayMs: 4,  damping: 0.22 },
  cathedral: { label: 'Cathedral', decay: 3.8, preDelayMs: 32, damping: 0.5 },
};

export const LIMITER_MODES = {
  off:   { label: 'Off' },
  soft:  { label: 'Soft Limiter', threshold: -1.5, knee: 3,  ratio: 20, attack: 0.003, release: 0.15 },
  night: { label: 'Night DRC',    threshold: -18,  knee: 12, ratio: 4,  attack: 0.01,  release: 0.25 },
};

const STORAGE_KEY = 'emp_dsp_v1';

function dbToLinear(db) {
  return Math.pow(10, db / 20);
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function createDefaultDspState() {
  return {
    bypassAll: false,
    eqEnabled: false,
    eqPreset: 'flat',
    preampDb: 0,
    bands: new Array(EQ_BANDS.length).fill(0),
    reverbEnabled: false,
    reverbPreset: 'hall',
    reverbWet: 0.28,
    reverbDecay: 2.0,
    limiterMode: 'soft', // 'off' | 'soft' | 'night'
  };
}

/**
 * Generates a realistic stereo exponential-decay reverb impulse response
 * with gentle high-frequency damping (one-pole lowpass per channel) and pre-delay.
 */
function generateImpulseResponse(ctx, { decay = 2.0, preDelayMs = 18, damping = 0.35 }) {
  const sampleRate = ctx.sampleRate;
  const safeDecay = clamp(decay, 0.25, 6.0);
  const preDelaySamples = Math.floor((clamp(preDelayMs, 0, 80) / 1000) * sampleRate);
  const tailSamples = Math.floor(safeDecay * sampleRate);
  const totalSamples = Math.max(128, preDelaySamples + tailSamples);

  const buffer = ctx.createBuffer(2, totalSamples, sampleRate);
  const lpAlpha = clamp(1 - damping * 0.85, 0.1, 0.98);

  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    let lpState = 0;
    // Slight deterministic decorrelation between L and R channels
    let seed = ch === 0 ? 1234567 : 89101112;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return (seed / 0x80000000) - 1;
    };

    for (let i = preDelaySamples; i < totalSamples; i++) {
      const t = (i - preDelaySamples) / tailSamples;
      // Smooth fade-in over first ~8ms to avoid harsh initial click
      const attackEnv = Math.min(1, (i - preDelaySamples) / (sampleRate * 0.008));
      // -60 dB decay curve (e^-6.9 * t)
      const decayEnv = Math.exp(-6.9 * t);
      const white = rand();
      lpState = lpState + lpAlpha * (white - lpState);
      data[i] = lpState * attackEnv * decayEnv * 0.55;
    }
  }
  return buffer;
}

export class DspChain {
  constructor() {
    this.state = this.#loadState();
    this.ctx = null;

    this.input = null;
    this.output = null;

    this.preampNode = null;
    this.eqNodes = [];
    this.dryGain = null;
    this.convolver = null;
    this.wetGain = null;
    this.reverbMerge = null;
    this.compressor = null;
    this.limiterBypassGain = null;
    this.limiterActiveGain = null;

    this._lastIrKey = '';
  }

  #loadState() {
    const defaults = createDefaultDspState();
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaults;
      const parsed = JSON.parse(raw);
      const bands = Array.isArray(parsed.bands) && parsed.bands.length === EQ_BANDS.length
        ? parsed.bands.map((b) => clamp(Number(b) || 0, -12, 12))
        : defaults.bands;
      return {
        bypassAll: Boolean(parsed.bypassAll),
        eqEnabled: Boolean(parsed.eqEnabled),
        eqPreset: typeof parsed.eqPreset === 'string' ? parsed.eqPreset : defaults.eqPreset,
        preampDb: clamp(Number(parsed.preampDb) || 0, -12, 12),
        bands,
        reverbEnabled: Boolean(parsed.reverbEnabled),
        reverbPreset: REVERB_PRESETS[parsed.reverbPreset] ? parsed.reverbPreset : defaults.reverbPreset,
        reverbWet: clamp(Number(parsed.reverbWet ?? defaults.reverbWet), 0, 1),
        reverbDecay: clamp(Number(parsed.reverbDecay ?? defaults.reverbDecay), 0.4, 4.5),
        limiterMode: LIMITER_MODES[parsed.limiterMode] ? parsed.limiterMode : defaults.limiterMode,
      };
    } catch {
      return defaults;
    }
  }

  #saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
    } catch {
      // ignore storage quota / private mode
    }
  }

  /**
   * Builds the Web Audio node graph inside the provided AudioContext.
   */
  attach(ctx) {
    if (this.ctx === ctx && this.input) return;
    this.ctx = ctx;

    this.input = ctx.createGain();
    this.preampNode = ctx.createGain();

    // 10-band EQ in series
    this.eqNodes = EQ_BANDS.map((band) => {
      const filter = ctx.createBiquadFilter();
      filter.type = band.type;
      filter.frequency.value = band.freq;
      if (band.type === 'peaking') {
        filter.Q.value = 1.41;
      }
      filter.gain.value = 0;
      return filter;
    });

    // Reverb parallel dry/wet
    this.dryGain = ctx.createGain();
    this.convolver = ctx.createConvolver();
    this.wetGain = ctx.createGain();
    this.reverbMerge = ctx.createGain();

    // Limiter / DRC with clean parallel bypass switch (zero disconnect clicks)
    this.compressor = ctx.createDynamicsCompressor();
    this.limiterActiveGain = ctx.createGain();
    this.limiterBypassGain = ctx.createGain();
    this.output = ctx.createGain();

    // Wire series EQ
    this.input.connect(this.preampNode);
    let cursor = this.preampNode;
    for (const node of this.eqNodes) {
      cursor.connect(node);
      cursor = node;
    }

    // Wire parallel reverb
    cursor.connect(this.dryGain);
    this.dryGain.connect(this.reverbMerge);

    cursor.connect(this.convolver);
    this.convolver.connect(this.wetGain);
    this.wetGain.connect(this.reverbMerge);

    // Wire parallel limiter/bypass
    this.reverbMerge.connect(this.compressor);
    this.compressor.connect(this.limiterActiveGain);
    this.limiterActiveGain.connect(this.output);

    this.reverbMerge.connect(this.limiterBypassGain);
    this.limiterBypassGain.connect(this.output);

    this._lastIrKey = '';
    this.#syncNodes();
  }

  #syncNodes() {
    if (!this.ctx || !this.input) return;
    const now = this.ctx.currentTime;
    const tc = 0.015;
    const active = !this.state.bypassAll;

    // 1. Preamp + 10-band EQ
    const eqOn = active && this.state.eqEnabled;
    this.preampNode.gain.setTargetAtTime(eqOn ? dbToLinear(this.state.preampDb) : 1.0, now, tc);
    for (let i = 0; i < this.eqNodes.length; i++) {
      const targetDb = eqOn ? this.state.bands[i] : 0;
      this.eqNodes[i].gain.setTargetAtTime(targetDb, now, tc);
    }

    // 2. Reverb (generate IR lazily only when enabled or parameters change)
    const revOn = active && this.state.reverbEnabled && this.state.reverbWet > 0.001;
    if (revOn) {
      const preset = REVERB_PRESETS[this.state.reverbPreset] || REVERB_PRESETS.hall;
      const irKey = `${this.state.reverbPreset}:${this.state.reverbDecay.toFixed(2)}:${this.ctx.sampleRate}`;
      if (irKey !== this._lastIrKey) {
        this.convolver.buffer = generateImpulseResponse(this.ctx, {
          decay: this.state.reverbDecay,
          preDelayMs: preset.preDelayMs,
          damping: preset.damping,
        });
        this._lastIrKey = irKey;
      }
      // Equal-power-ish dry/wet balance so enabling reverb keeps perceived loudness natural
      const wet = this.state.reverbWet;
      const dry = Math.cos(wet * Math.PI * 0.42);
      this.dryGain.gain.setTargetAtTime(dry, now, tc);
      this.wetGain.gain.setTargetAtTime(wet, now, tc);
    } else {
      this.dryGain.gain.setTargetAtTime(1.0, now, tc);
      this.wetGain.gain.setTargetAtTime(0.0, now, tc);
    }

    // 3. Limiter / DRC
    const limOn = active && this.state.limiterMode !== 'off';
    if (limOn) {
      const cfg = LIMITER_MODES[this.state.limiterMode] || LIMITER_MODES.soft;
      this.compressor.threshold.setTargetAtTime(cfg.threshold, now, tc);
      this.compressor.knee.setTargetAtTime(cfg.knee, now, tc);
      this.compressor.ratio.setTargetAtTime(cfg.ratio, now, tc);
      this.compressor.attack.setTargetAtTime(cfg.attack, now, tc);
      this.compressor.release.setTargetAtTime(cfg.release, now, tc);
      this.limiterActiveGain.gain.setTargetAtTime(1.0, now, tc);
      this.limiterBypassGain.gain.setTargetAtTime(0.0, now, tc);
    } else {
      this.limiterActiveGain.gain.setTargetAtTime(0.0, now, tc);
      this.limiterBypassGain.gain.setTargetAtTime(1.0, now, tc);
    }
  }

  getState() {
    return {
      ...this.state,
      bands: this.state.bands.slice(),
    };
  }

  getActiveSummaryTags() {
    if (this.state.bypassAll) return [];
    const tags = [];
    if (this.state.eqEnabled) tags.push('eq');
    if (this.state.reverbEnabled && this.state.reverbWet > 0.001) tags.push('rev');
    if (this.state.limiterMode === 'soft') tags.push('lim');
    if (this.state.limiterMode === 'night') tags.push('drc');
    return tags;
  }

  getLimiterReductionDb() {
    if (!this.compressor || this.state.bypassAll || this.state.limiterMode === 'off') {
      return 0;
    }
    return Number.isFinite(this.compressor.reduction) ? this.compressor.reduction : 0;
  }

  setBypassAll(bypass) {
    this.state.bypassAll = Boolean(bypass);
    this.#saveState();
    this.#syncNodes();
  }

  setEqEnabled(enabled) {
    this.state.eqEnabled = Boolean(enabled);
    if (enabled) this.state.bypassAll = false;
    this.#saveState();
    this.#syncNodes();
  }

  setPreamp(db) {
    this.state.preampDb = clamp(Number(db) || 0, -12, 12);
    this.state.eqPreset = 'custom';
    this.#saveState();
    this.#syncNodes();
  }

  setBand(index, db) {
    if (index < 0 || index >= this.state.bands.length) return;
    this.state.bands[index] = clamp(Number(db) || 0, -12, 12);
    this.state.eqPreset = 'custom';
    this.#saveState();
    this.#syncNodes();
  }

  applyEqPreset(presetKey) {
    const preset = EQ_PRESETS[presetKey];
    if (!preset) return;
    this.state.eqPreset = presetKey;
    this.state.preampDb = preset.preamp;
    this.state.bands = preset.bands.slice();
    this.#saveState();
    this.#syncNodes();
  }

  resetEq() {
    this.applyEqPreset('flat');
  }

  setReverbEnabled(enabled) {
    this.state.reverbEnabled = Boolean(enabled);
    if (enabled) this.state.bypassAll = false;
    this.#saveState();
    this.#syncNodes();
  }

  setReverbPreset(presetKey) {
    const preset = REVERB_PRESETS[presetKey];
    if (!preset) return;
    this.state.reverbPreset = presetKey;
    this.state.reverbDecay = preset.decay;
    this.#saveState();
    this.#syncNodes();
  }

  setReverbWet(wet) {
    this.state.reverbWet = clamp(Number(wet) || 0, 0, 1);
    this.#saveState();
    this.#syncNodes();
  }

  setReverbDecay(decay) {
    this.state.reverbDecay = clamp(Number(decay) || 2.0, 0.4, 4.5);
    this.#saveState();
    this.#syncNodes();
  }

  setLimiterMode(mode) {
    if (!LIMITER_MODES[mode]) return;
    this.state.limiterMode = mode;
    if (mode !== 'off') this.state.bypassAll = false;
    this.#saveState();
    this.#syncNodes();
  }
}
