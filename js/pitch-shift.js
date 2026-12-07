/**
 * Lazy-loaded, true-bypassable real-time pitch shift stage powered by
 * Signalsmith Stretch (WASM inside an AudioWorkletProcessor).
 *
 * Signal topology:
 *   input ─┬─> bypassGain ─────────────────> output   (neutral / idle: 0 latency, 0 CPU)
 *          └─> SignalsmithStretch -> wetGain -> output (active live pitch shift)
 *
 * Combined with <audio>.playbackRate = tempo (preservesPitch = false), shifting
 * live pitch by (targetPitch - 12 * log2(tempo)) delivers independent pitch AND
 * tempo on streamed raw FLACs with zero full-file decoding.
 */

export class PitchShiftStage {
  constructor({ onStatusChange } = {}) {
    this.ctx = null;
    this.input = null;
    this.output = null;
    this.bypassGain = null;
    this.wetGain = null;

    this.stretchNode = null;
    this._initPromise = null;
    this._onStatusChange = onStatusChange || (() => {});

    this.status = 'idle'; // 'idle' | 'loading' | 'ready' | 'active' | 'unsupported' | 'error'
    this.errorMessage = '';
    this.activeSemitones = 0;
    this.isActive = false;
  }

  static isWorkletSupported(ctx) {
    return Boolean(
      typeof window !== 'undefined' &&
      window.isSecureContext &&
      ctx &&
      ctx.audioWorklet &&
      typeof AudioWorkletNode !== 'undefined'
    );
  }

  attach(ctx) {
    if (this.ctx === ctx && this.input) return;
    this.ctx = ctx;

    this.input = ctx.createGain();
    this.bypassGain = ctx.createGain();
    this.wetGain = ctx.createGain();
    this.output = ctx.createGain();

    this.bypassGain.gain.value = 1.0;
    this.wetGain.gain.value = 0.0;

    this.input.connect(this.bypassGain);
    this.bypassGain.connect(this.output);
    this.wetGain.connect(this.output);

    if (!PitchShiftStage.isWorkletSupported(ctx)) {
      this.#setStatus(
        'unsupported',
        'AudioWorklet requires HTTPS or localhost. Linked speed and browser tempo still work.'
      );
    }
  }

  #setStatus(status, errorMessage = '') {
    this.status = status;
    this.errorMessage = errorMessage;
    this._onStatusChange({ status: this.status, errorMessage: this.errorMessage });
  }

  async ensureLoaded() {
    if (!this.ctx || !this.input) return false;
    if (this.stretchNode) return true;
    if (!PitchShiftStage.isWorkletSupported(this.ctx)) {
      this.#setStatus(
        'unsupported',
        'AudioWorklet requires HTTPS or localhost. Linked speed and browser tempo still work.'
      );
      return false;
    }

    if (this._initPromise) {
      return this._initPromise;
    }

    this.#setStatus('loading');
    this._initPromise = (async () => {
      try {
        const mod = await import('./vendor/SignalsmithStretch.mjs');
        const SignalsmithStretch = mod.default;
        const node = await SignalsmithStretch(this.ctx, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });

        this.stretchNode = node;
        this.input.connect(this.stretchNode);
        this.stretchNode.connect(this.wetGain);

        this.#setStatus('ready');
        return true;
      } catch (err) {
        this._initPromise = null;
        this.#setStatus('error', err?.message || 'Failed to load Signalsmith Stretch WASM.');
        return false;
      }
    })();

    return this._initPromise;
  }

  /**
   * Applies live pitch shift in semitones.
   * When |semitones| <= 0.01 (or bypassed), switches cleanly to true bypass.
   */
  async setSemitones(semitones, { bypass = false } = {}) {
    const clamped = Math.max(-24, Math.min(24, Number(semitones) || 0));
    this.activeSemitones = clamped;

    if (!this.ctx || !this.input) return false;

    const shouldProcess = !bypass && Math.abs(clamped) > 0.01;
    const now = this.ctx.currentTime;

    if (!shouldProcess) {
      this.isActive = false;
      this.bypassGain.gain.setTargetAtTime(1.0, now, 0.015);
      this.wetGain.gain.setTargetAtTime(0.0, now, 0.015);
      if (this.stretchNode) {
        try {
          this.stretchNode.schedule({ active: false, semitones: 0 });
        } catch {
          // ignore
        }
        if (this.status === 'active') {
          this.#setStatus('ready');
        }
      }
      return true;
    }

    const ok = await this.ensureLoaded();
    if (!ok || !this.stretchNode) {
      this.isActive = false;
      this.bypassGain.gain.setTargetAtTime(1.0, this.ctx.currentTime, 0.015);
      this.wetGain.gain.setTargetAtTime(0.0, this.ctx.currentTime, 0.015);
      return false;
    }

    // Re-check in case another call bypassed while loading
    if (Math.abs(this.activeSemitones) <= 0.01) return true;

    try {
      this.stretchNode.schedule({
        active: true,
        semitones: this.activeSemitones,
        tonalityHz: 8000,
      });
    } catch {
      return false;
    }

    const t = this.ctx.currentTime;
    this.isActive = true;
    this.bypassGain.gain.setTargetAtTime(0.0, t, 0.015);
    this.wetGain.gain.setTargetAtTime(1.0, t, 0.015);
    this.#setStatus('active');
    return true;
  }

  getState() {
    return {
      status: this.status,
      errorMessage: this.errorMessage,
      isActive: this.isActive,
      activeSemitones: this.activeSemitones,
      supported: this.ctx
        ? PitchShiftStage.isWorkletSupported(this.ctx)
        : Boolean(typeof window !== 'undefined' && window.isSecureContext && typeof AudioWorkletNode !== 'undefined'),
    };
  }
}
