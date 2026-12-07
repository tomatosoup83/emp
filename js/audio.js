import { DspChain } from './dsp.js';
import { PitchShiftStage } from './pitch-shift.js';
import {
  loadReplayGainSettings,
  saveReplayGainSettings,
  resolveReplayGain,
} from './replaygain.js';

const VOLUME_STORAGE_KEY = 'emp_volume_v1';
const PLAYBACK_STORAGE_KEY = 'emp_playback_v1';
const TRANSCODE_STORAGE_KEY = 'emp_transcode_v1';
const PRELOAD_WINDOW_SEC = 20;

/**
 * Extensible catalog of stream / transcode formats.
 * Add future formats here and the UI automatically picks them up
 * in both the stream and fallback selectors.
 */
export const TRANSCODE_FORMATS = Object.freeze([
  Object.freeze({
    id: 'raw',
    label: 'raw (original)',
    shortLabel: 'raw',
    subsonicFormat: 'raw',
    supportsBitrate: false,
    fallbackEligible: false,
  }),
  Object.freeze({
    id: 'flac',
    label: 'flac (lossless)',
    shortLabel: 'flac',
    subsonicFormat: 'flac',
    supportsBitrate: false,
    fallbackEligible: true,
  }),
  Object.freeze({
    id: 'opus',
    label: 'opus',
    shortLabel: 'opus',
    subsonicFormat: 'opus',
    supportsBitrate: true,
    fallbackEligible: true,
  }),
  Object.freeze({
    id: 'aac',
    label: 'aac',
    shortLabel: 'aac',
    subsonicFormat: 'aac',
    supportsBitrate: true,
    fallbackEligible: true,
  }),
]);

export const TRANSCODE_BITRATES = Object.freeze([196, 256, 320]);
const DEFAULT_TRANSCODE_BITRATE = 256;

export function getTranscodeFormatById(id) {
  return TRANSCODE_FORMATS.find((f) => f.id === id) || TRANSCODE_FORMATS[0];
}

export function getFallbackFormats() {
  return TRANSCODE_FORMATS.filter((f) => f.fallbackEligible);
}

export function getFallbackFormatById(id) {
  const fallbacks = getFallbackFormats();
  return fallbacks.find((f) => f.id === id) || fallbacks[0];
}

export function normalizeTranscodeBitrate(value) {
  const n = Number(value);
  return TRANSCODE_BITRATES.includes(n) ? n : DEFAULT_TRANSCODE_BITRATE;
}

function detectBrowserAlacSupport() {
  try {
    if (typeof document === 'undefined') return true;
    const probe = document.createElement('audio');
    if (!probe || typeof probe.canPlayType !== 'function') return true;
    return probe.canPlayType('audio/mp4; codecs="alac"') !== '';
  } catch {
    return true;
  }
}

function isLikelyAlacTrack(track) {
  if (!track) return false;
  const suffix = (track.suffix || '').toLowerCase();
  const contentType = (track.contentType || '').toLowerCase();
  const isMp4Audio = suffix === 'm4a' || contentType === 'audio/mp4' || contentType === 'audio/x-m4a';
  return isMp4Audio && Number(track.bitDepth || 0) > 0;
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function decodeAudioCompat(ctx, arrayBuffer) {
  return new Promise((resolve, reject) => {
    try {
      const maybePromise = ctx.decodeAudioData(
        arrayBuffer,
        (decoded) => resolve(decoded),
        (err) => reject(err || new Error('Browser could not decode this audio format.'))
      );
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(resolve, reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}

function buildEqualPowerCurves(steps = 32) {
  const fadeIn = new Float32Array(steps);
  const fadeOut = new Float32Array(steps);
  for (let i = 0; i < steps; i++) {
    const x = i / (steps - 1);
    fadeIn[i] = Math.sin(x * Math.PI * 0.5);
    fadeOut[i] = Math.cos(x * Math.PI * 0.5);
  }
  return { fadeIn, fadeOut };
}

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Generates an in-memory 16-bit mono WAV Blob (~15s at 8kHz, ~240 KB) with an
 * inaudible -90 dBFS 1-LSB dither so Safari/iOS/Chrome treat the keepalive
 * <audio> element as an active, audible media session without affecting DSP output.
 */
function createKeepaliveWavUrl(durationSec = 15, sampleRate = 8000) {
  const numSamples = Math.max(sampleRate, Math.floor(durationSec * sampleRate));
  const dataSize = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  // Sparse ±1 LSB (-90.3 dBFS) dither so browsers don't drop the session as digital silence
  for (let i = 0; i < numSamples; i++) {
    const sample = (i & 63) === 0 ? ((i & 64) === 0 ? 1 : -1) : 0;
    view.setInt16(44 + i * 2, sample, true);
  }

  return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
}

/**
 * Decoupled dual-deck AudioBuffer playback engine built purely on Web Audio API.
 *
 * Bypasses HTMLMediaElement + createMediaElementSource completely — eliminating
 * Safari/WebKit's end-of-track truncation bug while delivering true sample-accurate
 * gapless playback and full Web Audio DSP across Safari, Firefox, and Chrome.
 *
 * Signal chain:
 *   Deck A (AudioBufferSourceNode) -> deckAGain ─┐
 *                                                ├─> inputGain -> PitchShiftStage (WASM) -> DspChain (EQ/Reverb/Limiter) -> masterGain -> destination
 *   Deck B (AudioBufferSourceNode) -> deckBGain ─┘
 */
export class AudioEngine extends EventTarget {
  constructor(api) {
    super();
    this.api = api;

    this.queue = [];
    this.originalQueue = [];
    this.currentIndex = -1;
    this.currentTrack = null;

    this.volume = this.#loadSavedVolume();
    this.muted = false;
    this.isPlaying = false;
    this.isLoading = false;

    const savedCfg = this.#loadPlaybackConfig();
    this.gaplessEnabled = savedCfg.gaplessEnabled;
    this.crossfadeSec = savedCfg.crossfadeSec;
    this.pitchMode = savedCfg.pitchMode; // 'linked' | 'independent'
    this.speed = savedCfg.speed; // 0.50 .. 2.00
    this.pitchSemitones = savedCfg.pitchSemitones; // -12 .. +12
    this.repeatMode = savedCfg.repeatMode; // 'off' | 'all' | 'one'
    this.shuffleEnabled = savedCfg.shuffleEnabled;

    // Stream & Transcoding settings (independent of DSP effects / bypass)
    const savedTranscode = this.#loadTranscodeConfig();
    this.transcodeFormat = savedTranscode.format; // 'raw' | 'flac' | 'opus' | 'aac'
    this.transcodeBitrate = savedTranscode.bitrate; // 196 | 256 | 320
    this.autoFallback = savedTranscode.autoFallback;
    this.fallbackFormat = savedTranscode.fallbackFormat; // 'flac' | 'opus' | 'aac'
    this._browserSupportsAlac = detectBrowserAlacSupport();
    this.activeStreamInfo = null; // { formatId, requestedFormatId, subsonicFormat, maxBitRate, label, isFallback, passthrough, reason }

    this.audioMode = 'webaudio';
    this.audioCtx = null;
    this.inputGain = null;
    this.masterGain = null;
    this.meterSplitter = null;
    this.analyserL = null;
    this.analyserR = null;
    this._meterBufL = new Float32Array(256);
    this._meterBufR = new Float32Array(256);

    this.dsp = new DspChain();
    this.rgSettings = loadReplayGainSettings();
    this.currentRgInfo = resolveReplayGain({
      track: null,
      settings: this.rgSettings,
      bypassAll: this.dsp.state.bypassAll,
    });
    this.pitchStage = new PitchShiftStage({
      onStatusChange: () => {
        this.#emitDspChange();
      },
    });

    // Dual deck gain nodes (created once inside AudioContext)
    this.deckA = { id: 'A', rgGain: null, gainNode: null };
    this.deckB = { id: 'B', rgGain: null, gainNode: null };
    this.activeDeck = this.deckA;
    this.standbyDeck = this.deckB;

    // Active playback state (AudioBuffer + exact AudioContext clock anchor)
    this.activeBuffer = null;
    this.activeSource = null;
    this.anchorOffset = 0; // seconds inside activeBuffer at anchorCtxTime
    this.anchorCtxTime = 0; // audioCtx.currentTime at anchorOffset
    this.anchorRate = this.speed;
    this.pausedOffset = 0;
    this.downloadProgress = 0; // 0..1 while fetching active track

    // Preloaded next track (decoded AudioBuffer ready for sample-accurate start)
    this.preloaded = null; // { track, buffer, streamInfo }
    this.preloadingTrack = null; // track currently being fetched/decoded

    // Scheduled gapless / crossfade handoff on standbyDeck
    this.scheduledNext = null; // { track, buffer, streamInfo, source, deck, startTime, fadeDur, rate }
    this._promoteTimer = null;
    this._preloadTimer = null;

    // Outgoing crossfade source finishing its fade-out
    this.outgoing = null; // { source, deck, cleanupTimer }

    // Background audio & OS Media Session keepalive anchor (<audio> element)
    this._keepaliveAudio = null;
    this._keepaliveUrl = null;
    this._keepaliveWantPlaying = false;
    this._pauseAfterLoad = false;

    // Fetch cancellation & race protection
    this._loadGen = 0;
    this._preloadGen = 0;
    this._activeFetchCtrl = null;
    this._preloadFetchCtrl = null;
    this._rafId = null;

    this.#configureAudioSession();
    this.#initMediaSession();
    this.#initVisibilityGuard();
  }

  #loadSavedVolume() {
    try {
      const saved = parseFloat(localStorage.getItem(VOLUME_STORAGE_KEY));
      if (!Number.isNaN(saved) && saved >= 0 && saved <= 1) {
        return saved;
      }
    } catch {
      // ignore
    }
    return 0.8;
  }

  #saveVolume(vol) {
    try {
      localStorage.setItem(VOLUME_STORAGE_KEY, String(vol));
    } catch {
      // ignore
    }
  }

  #loadPlaybackConfig() {
    const defaults = {
      gaplessEnabled: true,
      crossfadeSec: 0,
      pitchMode: 'linked',
      speed: 1.0,
      pitchSemitones: 0,
      repeatMode: 'off',
      shuffleEnabled: false,
    };
    try {
      const raw = localStorage.getItem(PLAYBACK_STORAGE_KEY);
      if (!raw) return defaults;
      const p = JSON.parse(raw);
      return {
        gaplessEnabled: p.gaplessEnabled !== undefined ? Boolean(p.gaplessEnabled) : true,
        crossfadeSec: clamp(Number(p.crossfadeSec) || 0, 0, 8),
        pitchMode: p.pitchMode === 'independent' ? 'independent' : 'linked',
        speed: clamp(Number(p.speed) || 1.0, 0.5, 2.0),
        pitchSemitones: clamp(Number(p.pitchSemitones) || 0, -12, 12),
        repeatMode: ['off', 'all', 'one'].includes(p.repeatMode) ? p.repeatMode : 'off',
        shuffleEnabled: Boolean(p.shuffleEnabled),
      };
    } catch {
      return defaults;
    }
  }

  #savePlaybackConfig() {
    try {
      localStorage.setItem(
        PLAYBACK_STORAGE_KEY,
        JSON.stringify({
          gaplessEnabled: this.gaplessEnabled,
          crossfadeSec: this.crossfadeSec,
          pitchMode: this.pitchMode,
          speed: this.speed,
          pitchSemitones: this.pitchSemitones,
          repeatMode: this.repeatMode,
          shuffleEnabled: this.shuffleEnabled,
        })
      );
    } catch {
      // ignore
    }
  }

  #loadTranscodeConfig() {
    const defaultFallback = getFallbackFormats()[0]?.id || 'flac';
    const defaults = {
      format: 'raw',
      bitrate: DEFAULT_TRANSCODE_BITRATE,
      autoFallback: true,
      fallbackFormat: defaultFallback,
    };
    try {
      const raw = localStorage.getItem(TRANSCODE_STORAGE_KEY);
      if (!raw) return defaults;
      const p = JSON.parse(raw);
      return {
        format: getTranscodeFormatById(p.format).id,
        bitrate: normalizeTranscodeBitrate(p.bitrate),
        autoFallback: p.autoFallback !== undefined ? Boolean(p.autoFallback) : true,
        fallbackFormat: getFallbackFormatById(p.fallbackFormat).id,
      };
    } catch {
      return defaults;
    }
  }

  #saveTranscodeConfig() {
    try {
      localStorage.setItem(
        TRANSCODE_STORAGE_KEY,
        JSON.stringify({
          format: this.transcodeFormat,
          bitrate: this.transcodeBitrate,
          autoFallback: this.autoFallback,
          fallbackFormat: this.fallbackFormat,
        })
      );
    } catch {
      // ignore
    }
  }

  /**
   * Configures iOS 16.4+ Safari AudioSession as 'playback' so Web Audio bypasses
   * the hardware silent switch and persists across lock screen / backgrounding.
   */
  #configureAudioSession() {
    try {
      if (typeof navigator !== 'undefined' && 'audioSession' in navigator) {
        if (navigator.audioSession.type !== 'playback') {
          navigator.audioSession.type = 'playback';
        }
      }
    } catch {
      // ignore on unsupported browsers
    }
  }

  /**
   * Ensures a persistent hidden <audio> element exists to anchor the OS Now Playing
   * media session and keep iOS/mobile background playback alive alongside Web Audio.
   */
  #ensureKeepaliveAudio() {
    if (this._keepaliveAudio || typeof document === 'undefined') return this._keepaliveAudio;

    try {
      const audio = document.createElement('audio');
      this._keepaliveUrl = createKeepaliveWavUrl(15, 8000);
      audio.src = this._keepaliveUrl;
      audio.loop = true;
      audio.preload = 'auto';
      audio.playsInline = true;
      audio.setAttribute('playsinline', '');
      audio.setAttribute('webkit-playsinline', '');
      audio.setAttribute('aria-hidden', 'true');
      audio.muted = false;
      audio.volume = 1.0;
      audio.style.display = 'none';

      // Keep OS scrubber pinned to real track duration whenever keepalive loops/starts
      const syncPos = () => {
        if (this.currentTrack) {
          this.#updateMediaSessionPositionState();
        }
      };
      audio.addEventListener('loadedmetadata', syncPos);
      audio.addEventListener('playing', syncPos);
      audio.addEventListener('seeked', syncPos);

      // Sync OS-initiated pauses (Lock Screen pause, AirPods removed, phone call / Siri)
      audio.addEventListener('pause', () => {
        if (!this._keepaliveWantPlaying) return;
        if (this.isPlaying) {
          this.pause();
        } else if (this.isLoading) {
          this._pauseAfterLoad = true;
          this._keepaliveWantPlaying = false;
          this.#updateMediaSessionState('paused');
        }
      });

      // Sync OS-initiated resumes routed directly to the <audio> element
      audio.addEventListener('play', () => {
        syncPos();
        if (!this._keepaliveWantPlaying && !this.isPlaying && !this.isLoading && this.currentTrack) {
          this.play();
        }
      });

      if (document.body) {
        document.body.appendChild(audio);
      }
      this._keepaliveAudio = audio;
    } catch {
      this._keepaliveAudio = null;
    }
    return this._keepaliveAudio;
  }

  /**
   * Must be called synchronously inside user interaction handlers alongside
   * #ensureAudioContext() so iOS Safari unlocks the HTMLMediaElement session.
   */
  #startKeepalive() {
    this.#configureAudioSession();
    const audio = this.#ensureKeepaliveAudio();
    this._keepaliveWantPlaying = true;
    if (!audio) return;
    if (audio.paused) {
      try {
        const p = audio.play();
        if (p && typeof p.then === 'function') {
          p.then(() => {
            if (this.currentTrack) {
              this.#updateMediaSessionMetadata(this.currentTrack);
              this.#updateMediaSessionPositionState();
            }
          }).catch(() => {});
        }
      } catch {
        // ignore autoplay restrictions
      }
    }
  }

  #pauseKeepalive() {
    this._keepaliveWantPlaying = false;
    const audio = this._keepaliveAudio;
    if (!audio) return;
    if (!audio.paused) {
      try {
        audio.pause();
      } catch {
        // ignore
      }
    }
  }

  /**
   * Must be called synchronously inside user interaction handlers so Safari
   * unlocks AudioContext before any async fetch/decode awaits.
   */
  #ensureAudioContext() {
    this.#configureAudioSession();
    if (!this.audioCtx) {
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextCtor) {
        throw new Error('Web Audio API is not supported in this browser.');
      }
      this.audioCtx = new AudioContextCtor();
      this.audioCtx.addEventListener('statechange', () => {
        if (!this.audioCtx) return;
        if (this.audioCtx.state === 'interrupted' && this.isPlaying) {
          this.pause();
        } else if (this.audioCtx.state === 'running' && this.isPlaying) {
          this.#updateMediaSessionPositionState();
        }
      });
      this.inputGain = this.audioCtx.createGain();
      this.masterGain = this.audioCtx.createGain();
      this.masterGain.gain.value = this.muted ? 0 : this.volume;

      this.deckA.rgGain = this.audioCtx.createGain();
      this.deckB.rgGain = this.audioCtx.createGain();
      this.deckA.rgGain.gain.value = 1.0;
      this.deckB.rgGain.gain.value = 1.0;

      this.deckA.gainNode = this.audioCtx.createGain();
      this.deckB.gainNode = this.audioCtx.createGain();
      this.deckA.gainNode.gain.value = 1.0;
      this.deckB.gainNode.gain.value = 0.0;

      this.deckA.rgGain.connect(this.deckA.gainNode);
      this.deckB.rgGain.connect(this.deckB.gainNode);
      this.deckA.gainNode.connect(this.inputGain);
      this.deckB.gainNode.connect(this.inputGain);

      this.pitchStage.attach(this.audioCtx);
      this.dsp.attach(this.audioCtx);

      // inputGain -> pitchStage -> dsp (EQ + Reverb + Limiter) -> masterGain -> destination
      this.inputGain.connect(this.pitchStage.input);
      this.pitchStage.output.connect(this.dsp.input);
      this.dsp.output.connect(this.masterGain);
      this.masterGain.connect(this.audioCtx.destination);

      // Lightweight stereo L/R peak meter tap (zero audio mutation)
      this.meterSplitter = this.audioCtx.createChannelSplitter(2);
      this.analyserL = this.audioCtx.createAnalyser();
      this.analyserR = this.audioCtx.createAnalyser();
      this.analyserL.fftSize = 256;
      this.analyserR.fftSize = 256;
      this.analyserL.smoothingTimeConstant = 0;
      this.analyserR.smoothingTimeConstant = 0;
      this.masterGain.connect(this.meterSplitter);
      this.meterSplitter.connect(this.analyserL, 0);
      this.meterSplitter.connect(this.analyserR, 1);

      this.#applyPitchWorklet();
      this.#emitDspChange();
    }

    if (this.audioCtx.state === 'suspended' || this.audioCtx.state === 'interrupted') {
      this.audioCtx.resume().catch(() => {});
    }
  }

  #initVisibilityGuard() {
    if (typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.isPlaying && this.audioCtx) {
        if (this.audioCtx.state === 'suspended' || this.audioCtx.state === 'interrupted') {
          this.audioCtx.resume().catch(() => {});
        }
        this.#checkScheduledPromotion();
        this.#maybePreloadNext();
        this.#updateMediaSessionPositionState();
        this.#emitTimeUpdate();
      }
    });
  }

  // =========================================================================
  // FETCH & DECODE (with streaming download progress + AbortController)
  // =========================================================================

  #effectiveBitrateForProfile(profile) {
    return profile?.supportsBitrate ? this.transcodeBitrate : null;
  }

  #formatStreamLabel(profile, bitrate, { passthrough = false, requestedFormatId = '' } = {}) {
    if (passthrough) {
      return `raw (already ${requestedFormatId})`;
    }
    if (bitrate) {
      return `${profile.shortLabel} ${bitrate}k`;
    }
    return profile.shortLabel;
  }

  #resolveInitialStreamPlan(track) {
    const requested = getTranscodeFormatById(this.transcodeFormat);

    // Explicit transcode format selected (non-raw)
    if (requested.id !== 'raw') {
      const suffix = (track?.suffix || '').toLowerCase();
      // Avoid redundant server re-encoding when track is already lossless in the target format
      if (requested.subsonicFormat === 'flac' && suffix === 'flac' && !requested.supportsBitrate) {
        return {
          profile: getTranscodeFormatById('raw'),
          maxBitRate: null,
          requestedFormatId: requested.id,
          isFallback: false,
          passthrough: true,
          reason: 'already flac',
        };
      }
      return {
        profile: requested,
        maxBitRate: this.#effectiveBitrateForProfile(requested),
        requestedFormatId: requested.id,
        isFallback: false,
        passthrough: false,
        reason: '',
      };
    }

    // Raw mode with automatic fallback: skip doomed ALAC raw fetch on browsers without ALAC support
    if (this.autoFallback && !this._browserSupportsAlac && isLikelyAlacTrack(track)) {
      const fallback = getFallbackFormatById(this.fallbackFormat);
      return {
        profile: fallback,
        maxBitRate: this.#effectiveBitrateForProfile(fallback),
        requestedFormatId: 'raw',
        isFallback: true,
        passthrough: false,
        reason: 'alac unsupported by browser',
      };
    }

    return {
      profile: requested,
      maxBitRate: null,
      requestedFormatId: 'raw',
      isFallback: false,
      passthrough: false,
      reason: '',
    };
  }

  async #fetchAndDecodeWithProfile(track, profile, maxBitRate, signal, onProgress = null) {
    const url = this.api.getStreamUrl(track.id, {
      format: profile.subsonicFormat,
      maxBitRate,
    });
    const res = await fetch(url, { method: 'GET', credentials: 'omit', signal });
    if (!res.ok) {
      const err = new Error(`Stream request failed (HTTP ${res.status})`);
      err.stage = 'fetch';
      throw err;
    }

    let arrayBuffer;
    const total = Number(res.headers.get('content-length')) || 0;
    if (onProgress && res.body && typeof res.body.getReader === 'function' && total > 0) {
      const reader = res.body.getReader();
      const chunks = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.byteLength;
        onProgress(Math.min(1, received / total));
      }
      const combined = new Uint8Array(received);
      let pos = 0;
      for (const chunk of chunks) {
        combined.set(chunk, pos);
        pos += chunk.byteLength;
      }
      arrayBuffer = combined.buffer;
    } else {
      arrayBuffer = await res.arrayBuffer();
      if (onProgress) onProgress(1);
    }

    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    try {
      return await decodeAudioCompat(this.audioCtx, arrayBuffer);
    } catch (decodeErr) {
      if (decodeErr && typeof decodeErr === 'object') {
        decodeErr.stage = 'decode';
      }
      throw decodeErr;
    }
  }

  async #fetchAndDecode(track, signal, onProgress = null) {
    const plan = this.#resolveInitialStreamPlan(track);

    try {
      const buffer = await this.#fetchAndDecodeWithProfile(
        track,
        plan.profile,
        plan.maxBitRate,
        signal,
        onProgress
      );
      return {
        buffer,
        streamInfo: {
          formatId: plan.profile.id,
          requestedFormatId: plan.requestedFormatId,
          subsonicFormat: plan.profile.subsonicFormat,
          maxBitRate: plan.maxBitRate,
          label: this.#formatStreamLabel(plan.profile, plan.maxBitRate, {
            passthrough: plan.passthrough,
            requestedFormatId: plan.requestedFormatId,
          }),
          isFallback: plan.isFallback,
          passthrough: plan.passthrough,
          reason: plan.reason,
        },
      };
    } catch (err) {
      if (signal.aborted || (err && err.name === 'AbortError')) {
        throw err;
      }

      // Reactive automatic fallback when raw audio cannot be decoded by the browser
      const canFallback =
        this.autoFallback &&
        plan.profile.id === 'raw' &&
        !plan.isFallback &&
        err?.stage === 'decode';

      if (!canFallback) {
        throw err;
      }

      const fallback = getFallbackFormatById(this.fallbackFormat);
      const fallbackBitrate = this.#effectiveBitrateForProfile(fallback);
      if (onProgress) onProgress(0);
      const buffer = await this.#fetchAndDecodeWithProfile(
        track,
        fallback,
        fallbackBitrate,
        signal,
        onProgress
      );
      return {
        buffer,
        streamInfo: {
          formatId: fallback.id,
          requestedFormatId: 'raw',
          subsonicFormat: fallback.subsonicFormat,
          maxBitRate: fallbackBitrate,
          label: this.#formatStreamLabel(fallback, fallbackBitrate),
          isFallback: true,
          passthrough: false,
          reason: 'raw decode failed',
        },
      };
    }
  }

  // =========================================================================
  // EXACT CLOCK MATH
  // =========================================================================

  #getActiveDuration() {
    if (this.activeBuffer && Number.isFinite(this.activeBuffer.duration)) {
      return this.activeBuffer.duration;
    }
    return this.currentTrack?.duration || 0;
  }

  #getCurrentTime() {
    const dur = this.#getActiveDuration();
    if (!this.activeBuffer) return 0;
    if (!this.isPlaying || !this.audioCtx) {
      return clamp(this.pausedOffset, 0, dur);
    }
    const elapsed = Math.max(0, this.audioCtx.currentTime - this.anchorCtxTime);
    return clamp(this.anchorOffset + elapsed * this.anchorRate, 0, dur);
  }

  #getExactEndCtxTime() {
    if (!this.activeBuffer || !this.audioCtx || !this.isPlaying) return null;
    const remainingAudio = Math.max(0, this.activeBuffer.duration - this.anchorOffset);
    return this.anchorCtxTime + remainingAudio / this.anchorRate;
  }

  // =========================================================================
  // SOURCE LIFECYCLE & SAMPLE-ACCURATE GAPLESS / CROSSFADE SCHEDULING
  // =========================================================================

  #stopSourceSafe(source) {
    if (!source) return;
    source.onended = null;
    try {
      source.stop();
    } catch {
      // already stopped
    }
    try {
      source.disconnect();
    } catch {
      // already disconnected
    }
  }

  #cancelOutgoing() {
    if (!this.outgoing) return;
    if (this.outgoing.cleanupTimer) {
      clearTimeout(this.outgoing.cleanupTimer);
    }
    this.#stopSourceSafe(this.outgoing.source);
    if (this.outgoing.deck?.gainNode && this.audioCtx) {
      const now = this.audioCtx.currentTime;
      this.outgoing.deck.gainNode.gain.cancelScheduledValues(now);
      this.outgoing.deck.gainNode.gain.setValueAtTime(0, now);
    }
    this.outgoing = null;
  }

  #unscheduleNext() {
    if (this._promoteTimer) {
      clearTimeout(this._promoteTimer);
      this._promoteTimer = null;
    }
    if (!this.scheduledNext) return;
    const sched = this.scheduledNext;
    this.scheduledNext = null;
    this.#stopSourceSafe(sched.source);
    if (this.audioCtx) {
      const now = this.audioCtx.currentTime;
      if (sched.deck?.gainNode) {
        sched.deck.gainNode.gain.cancelScheduledValues(now);
        sched.deck.gainNode.gain.setValueAtTime(0, now);
      }
      // Restore active deck gain if a crossfade ramp had been scheduled on it
      if (this.isPlaying && this.activeDeck?.gainNode) {
        this.activeDeck.gainNode.gain.cancelScheduledValues(now);
        this.activeDeck.gainNode.gain.setValueAtTime(1.0, now);
      }
    }
  }

  #clearPreloadTimer() {
    if (this._preloadTimer) {
      clearTimeout(this._preloadTimer);
      this._preloadTimer = null;
    }
  }

  #schedulePreloadTimer() {
    this.#clearPreloadTimer();
    if (!this.isPlaying || !this.activeBuffer || !this.currentTrack) return;
    if (!this.gaplessEnabled && this.crossfadeSec <= 0) return;

    const nextIdx = this.#getNextIndex({ isAutoAdvance: true });
    if (nextIdx < 0) return;
    const nextTrack = this.queue[nextIdx];
    if (!nextTrack) return;
    if (this.preloaded && this.preloaded.track.id === nextTrack.id) return;
    if (this.preloadingTrack && this.preloadingTrack.id === nextTrack.id) return;

    const dur = this.activeBuffer.duration;
    const cur = this.#getCurrentTime();
    const triggerWindow = Math.max(PRELOAD_WINDOW_SEC, this.crossfadeSec + 8);
    const remaining = Math.max(0, dur - cur);

    if (dur <= triggerWindow + 5 || remaining <= triggerWindow) return;

    const delayMs = Math.max(500, Math.floor(((remaining - triggerWindow) / this.speed) * 1000) + 100);
    this._preloadTimer = setTimeout(() => {
      this._preloadTimer = null;
      this.#maybePreloadNext();
    }, delayMs);
  }

  #abortPreload() {
    this.#clearPreloadTimer();
    this._preloadGen += 1;
    if (this._preloadFetchCtrl) {
      this._preloadFetchCtrl.abort();
      this._preloadFetchCtrl = null;
    }
    this.preloadingTrack = null;
  }

  #clearPreloaded() {
    this.#unscheduleNext();
    this.#abortPreload();
    this.preloaded = null;
    this.#emitDeckChange();
  }

  #startActiveBufferAt(offsetSeconds, { fadeInMs = 4 } = {}) {
    if (!this.activeBuffer || !this.audioCtx) return;

    this.#unscheduleNext();
    this.#cancelOutgoing();
    this.#stopSourceSafe(this.activeSource);

    const safeOffset = clamp(offsetSeconds, 0, Math.max(0, this.activeBuffer.duration - 0.005));
    const now = this.audioCtx.currentTime;

    const source = this.audioCtx.createBufferSource();
    source.buffer = this.activeBuffer;
    source.playbackRate.setValueAtTime(this.speed, now);
    source.connect(this.activeDeck.rgGain);

    this.currentRgInfo = this.#applyReplayGainToDeck(this.activeDeck, {
      track: this.currentTrack,
      buffer: this.activeBuffer,
      index: this.currentIndex,
      smooth: false,
    });

    this.activeDeck.gainNode.gain.cancelScheduledValues(now);
    if (fadeInMs > 0) {
      this.activeDeck.gainNode.gain.setValueAtTime(0.0001, now);
      this.activeDeck.gainNode.gain.linearRampToValueAtTime(1.0, now + fadeInMs / 1000);
    } else {
      this.activeDeck.gainNode.gain.setValueAtTime(1.0, now);
    }

    this.standbyDeck.gainNode.gain.cancelScheduledValues(now);
    this.standbyDeck.gainNode.gain.setValueAtTime(0.0, now);

    this.activeSource = source;
    this.anchorOffset = safeOffset;
    this.anchorCtxTime = now;
    this.anchorRate = this.speed;
    this.pausedOffset = safeOffset;
    this.isPlaying = true;
    this.isLoading = false;

    source.onended = () => {
      if (this.activeSource !== source) return;
      this.#handleActiveSourceEnded();
    };

    source.start(now, safeOffset);

    this.#applyPitchWorklet();
    this.#startKeepalive();
    this.#emitPlayState();
    this.#emitDspChange();
    this.#updateMediaSessionState('playing');
    this.#updateMediaSessionPositionState();
    this.#emitTimeUpdate();
    this.#startUiTicker();

    // Immediately check if we should preload or schedule the next track
    this.#maybePreloadNext();
    this.#schedulePreloadedNext();
    this.#schedulePreloadTimer();
  }

  #getNextIndex({ isAutoAdvance = true } = {}) {
    if (this.queue.length === 0 || this.currentIndex < 0) return -1;
    if (isAutoAdvance && this.repeatMode === 'one') {
      return this.currentIndex;
    }
    if (this.currentIndex < this.queue.length - 1) {
      return this.currentIndex + 1;
    }
    if (this.repeatMode === 'all') {
      return 0;
    }
    return -1;
  }

  #getPrevIndex() {
    if (this.queue.length === 0 || this.currentIndex < 0) return -1;
    if (this.currentIndex > 0) return this.currentIndex - 1;
    if (this.repeatMode === 'all') return this.queue.length - 1;
    return -1;
  }

  #resyncStandbyQueue() {
    const nextIdx = this.#getNextIndex({ isAutoAdvance: true });
    const nextTrack = nextIdx >= 0 ? this.queue[nextIdx] : null;

    if (!nextTrack) {
      this.#clearPreloaded();
      return;
    }

    if (
      this.scheduledNext &&
      (this.scheduledNext.nextIndex !== nextIdx || this.scheduledNext.track.id !== nextTrack.id)
    ) {
      this.#unscheduleNext();
    }

    if (this.preloaded && this.preloaded.track.id !== nextTrack.id) {
      this.preloaded = null;
    }
    if (this.preloadingTrack && this.preloadingTrack.id !== nextTrack.id) {
      this.#abortPreload();
    }

    this.#maybePreloadNext();
    this.#schedulePreloadedNext();
    this.#emitDeckChange();
  }

  #handleActiveSourceEnded() {
    // If next track was already sample-accurately scheduled, promote it cleanly now
    if (this.scheduledNext) {
      this.#promoteScheduledNext();
      return;
    }

    this.dispatchEvent(new CustomEvent('ended', { detail: { track: this.currentTrack } }));

    const nextIdx = this.#getNextIndex({ isAutoAdvance: true });
    if (nextIdx >= 0) {
      if (nextIdx === this.currentIndex && this.activeBuffer) {
        // Repeat-one fallback without gapless enabled: replay decoded buffer immediately
        this.#startActiveBufferAt(0, { fadeInMs: 4 });
      } else {
        this.playAtIndex(nextIdx);
      }
    } else {
      this.activeSource = null;
      this.isPlaying = false;
      this.pausedOffset = 0;
      this.#clearPreloadTimer();
      this.#stopUiTicker();
      this.#pauseKeepalive();
      this.#emitPlayState();
      this.#updateMediaSessionState('paused');
      this.#updateMediaSessionPositionState();
      this.#emitTimeUpdate();
    }
  }

  #maybePreloadNext() {
    if (!this.gaplessEnabled && this.crossfadeSec <= 0) return;
    if (!this.activeBuffer || !this.currentTrack) return;

    const nextIdx = this.#getNextIndex({ isAutoAdvance: true });
    if (nextIdx < 0) return;
    const nextTrack = this.queue[nextIdx];
    if (!nextTrack) return;

    // Repeat-one or same track next: reuse activeBuffer instantly with 0 network fetch!
    if (nextTrack.id === this.currentTrack.id) {
      if (!this.preloaded || this.preloaded.buffer !== this.activeBuffer) {
        this.#abortPreload();
        this.preloaded = {
          track: nextTrack,
          buffer: this.activeBuffer,
          streamInfo: this.activeStreamInfo,
        };
        this.#emitDeckChange();
      }
      this.#schedulePreloadedNext();
      return;
    }

    // Already decoded or currently fetching the right next track
    if (this.preloaded && this.preloaded.track.id === nextTrack.id) {
      this.#schedulePreloadedNext();
      return;
    }
    if (this.preloadingTrack && this.preloadingTrack.id === nextTrack.id) return;

    const dur = this.activeBuffer.duration;
    const cur = this.#getCurrentTime();
    const triggerWindow = Math.max(PRELOAD_WINDOW_SEC, this.crossfadeSec + 8);
    const remaining = Math.max(0, dur - cur);

    if (dur <= triggerWindow + 5 || remaining <= triggerWindow) {
      this.#clearPreloadTimer();
      this.#startPreload(nextTrack);
    } else if (!this._preloadTimer) {
      this.#schedulePreloadTimer();
    }
  }

  async #startPreload(track) {
    this.#abortPreload();
    const gen = this._preloadGen;
    const ctrl = new AbortController();
    this._preloadFetchCtrl = ctrl;
    this.preloadingTrack = track;
    this.#emitDeckChange();

    try {
      const { buffer, streamInfo } = await this.#fetchAndDecode(track, ctrl.signal);
      if (gen !== this._preloadGen) return;
      this.preloadingTrack = null;
      this._preloadFetchCtrl = null;
      this.preloaded = { track, buffer, streamInfo };
      this.#emitDeckChange();
      if (this.isPlaying) {
        this.#schedulePreloadedNext();
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (gen !== this._preloadGen) return;
      this.preloadingTrack = null;
      this._preloadFetchCtrl = null;
      this.#emitDeckChange();
    }
  }

  /**
   * Schedules the preloaded next AudioBuffer on standbyDeck at the EXACT
   * AudioContext hardware clock timestamp (0-sample gapless or equal-power crossfade).
   */
  #schedulePreloadedNext() {
    if (!this.isPlaying || !this.activeBuffer || !this.audioCtx) return;
    if (!this.gaplessEnabled && this.crossfadeSec <= 0) return;

    const nextIdx = this.#getNextIndex({ isAutoAdvance: true });
    if (nextIdx < 0) return;
    const nextTrack = this.queue[nextIdx];
    if (!nextTrack || !this.preloaded || this.preloaded.track.id !== nextTrack.id) return;
    if (
      this.scheduledNext &&
      this.scheduledNext.nextIndex === nextIdx &&
      this.scheduledNext.track.id === nextTrack.id
    ) {
      return;
    }

    this.#unscheduleNext();

    const exactEndTime = this.#getExactEndCtxTime();
    if (exactEndTime === null) return;

    const now = this.audioCtx.currentTime;
    const nextBuffer = this.preloaded.buffer;

    const maxFade = Math.min(
      this.activeBuffer.duration * 0.45 / this.speed,
      nextBuffer.duration * 0.45 / this.speed
    );
    const fadeDur = this.crossfadeSec > 0 ? Math.min(this.crossfadeSec, maxFade) : 0;

    // Schedule exact start time on hardware clock (at least 15ms in the future)
    let startTime = exactEndTime - fadeDur;
    let effectiveFadeDur = fadeDur;
    if (startTime < now + 0.015) {
      startTime = now + 0.015;
      effectiveFadeDur = Math.max(0, exactEndTime - startTime);
    }

    const source = this.audioCtx.createBufferSource();
    source.buffer = nextBuffer;
    source.playbackRate.setValueAtTime(this.speed, startTime);
    source.connect(this.standbyDeck.rgGain);

    const nextRgInfo = this.#applyReplayGainToDeck(this.standbyDeck, {
      track: nextTrack,
      buffer: nextBuffer,
      index: nextIdx,
      smooth: false,
    });

    this.standbyDeck.gainNode.gain.cancelScheduledValues(now);
    this.activeDeck.gainNode.gain.cancelScheduledValues(now);

    if (effectiveFadeDur > 0.05) {
      const { fadeIn, fadeOut } = buildEqualPowerCurves(32);
      this.standbyDeck.gainNode.gain.setValueAtTime(0.0, now);
      this.standbyDeck.gainNode.gain.setValueCurveAtTime(fadeIn, startTime, effectiveFadeDur);

      this.activeDeck.gainNode.gain.setValueAtTime(1.0, now);
      this.activeDeck.gainNode.gain.setValueCurveAtTime(fadeOut, startTime, effectiveFadeDur);
    } else {
      // Sample-accurate 0-gap cut right at exactEndTime
      this.standbyDeck.gainNode.gain.setValueAtTime(0.0, now);
      this.standbyDeck.gainNode.gain.setValueAtTime(1.0, startTime);
      this.activeDeck.gainNode.gain.setValueAtTime(1.0, now);
    }

    source.start(startTime, 0);

    this.scheduledNext = {
      nextIndex: nextIdx,
      track: nextTrack,
      buffer: nextBuffer,
      streamInfo: this.preloaded.streamInfo || null,
      source,
      deck: this.standbyDeck,
      startTime,
      fadeDur: effectiveFadeDur,
      rate: this.speed,
      rgInfo: nextRgInfo,
    };

    // Backup promotion timer so UI metadata updates even in background tabs where rAF pauses
    const delayMs = Math.max(0, Math.ceil((startTime - now) * 1000) + 12);
    this._promoteTimer = setTimeout(() => {
      this._promoteTimer = null;
      this.#checkScheduledPromotion();
    }, delayMs);
    this.#emitDeckChange();
  }

  #checkScheduledPromotion() {
    if (!this.scheduledNext || !this.audioCtx) return;
    if (this.audioCtx.currentTime >= this.scheduledNext.startTime - 0.005) {
      this.#promoteScheduledNext();
    }
  }

  #promoteScheduledNext() {
    const sched = this.scheduledNext;
    if (!sched) return;

    if (this._promoteTimer) {
      clearTimeout(this._promoteTimer);
      this._promoteTimer = null;
    }
    this.scheduledNext = null;

    const oldSource = this.activeSource;
    const oldDeck = this.activeDeck;

    // If crossfading, let oldSource finish its fade-out curve cleanly, then drop its AudioBuffer
    if (sched.fadeDur > 0.05 && oldSource) {
      oldSource.onended = () => {
        if (this.outgoing && this.outgoing.source === oldSource) {
          this.#cancelOutgoing();
        }
      };
      const cleanupMs = Math.ceil(sched.fadeDur * 1000) + 120;
      const cleanupTimer = setTimeout(() => {
        if (this.outgoing && this.outgoing.source === oldSource) {
          this.#cancelOutgoing();
        }
      }, cleanupMs);
      this.outgoing = { source: oldSource, deck: oldDeck, cleanupTimer };
    } else if (oldSource) {
      // Gapless: oldSource finishes naturally at startTime; detach its onended so it doesn't double-fire
      oldSource.onended = () => {
        try { oldSource.disconnect(); } catch { /* ignore */ }
      };
    }

    // Swap decks and adopt the already-running scheduled source!
    this.activeDeck = sched.deck;
    this.standbyDeck = oldDeck;
    this.activeSource = sched.source;
    this.activeBuffer = sched.buffer;
    this.activeStreamInfo = sched.streamInfo || null;
    this.preloaded = null;

    this.currentIndex = sched.nextIndex;
    this.currentTrack = sched.track;
    this.currentRgInfo = sched.rgInfo || resolveReplayGain({
      track: this.currentTrack,
      buffer: this.activeBuffer,
      queue: this.queue,
      index: this.currentIndex,
      settings: this.rgSettings,
      bypassAll: this.dsp.state.bypassAll,
    });
    this.anchorOffset = 0;
    this.anchorCtxTime = sched.startTime;
    this.anchorRate = sched.rate;
    this.pausedOffset = 0;
    this.downloadProgress = 1;
    this.isPlaying = true;
    this.isLoading = false;

    const promotedSource = sched.source;
    promotedSource.onended = () => {
      if (this.activeSource !== promotedSource) return;
      this.#handleActiveSourceEnded();
    };

    this.#updateMediaSessionMetadata(this.currentTrack);
    this.#updateMediaSessionState('playing');
    this.#updateMediaSessionPositionState();
    this.dispatchEvent(new CustomEvent('trackchange', {
      detail: {
        track: this.currentTrack,
        index: this.currentIndex,
        queue: this.queue,
      },
    }));
    this.#emitPlayState();
    this.#emitDeckChange();
    this.#emitDspChange();
    this.#emitTranscodeChange();
    this.#emitQueueChange();
    this.#emitTimeUpdate();

    // Immediately evaluate preloading for the subsequent track
    this.#maybePreloadNext();
    this.#schedulePreloadTimer();
  }

  // =========================================================================
  // UI TICKER (smooth timeupdate + preload trigger + promotion watch)
  // =========================================================================

  #startUiTicker() {
    if (this._rafId) return;
    let lastUiEmit = 0;
    const loop = (ts) => {
      this._rafId = null;
      if (!this.isPlaying) return;

      this.#checkScheduledPromotion();

      if (ts - lastUiEmit >= 60) {
        lastUiEmit = ts;
        this.#emitTimeUpdate();
        this.#maybePreloadNext();
      }

      if (this.isPlaying) {
        this._rafId = requestAnimationFrame(loop);
      }
    };
    this._rafId = requestAnimationFrame(loop);
  }

  #stopUiTicker() {
    if (this._rafId) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
  }

  // =========================================================================
  // ACTIVE TRACK LOADING
  // =========================================================================

  async #loadAndPlayCurrent({ usePreloadedIfMatch = true } = {}) {
    const track = this.currentTrack;
    if (!track) return;

    this._loadGen += 1;
    const gen = this._loadGen;

    if (this._activeFetchCtrl) {
      this._activeFetchCtrl.abort();
      this._activeFetchCtrl = null;
    }

    this.#unscheduleNext();
    this.#clearPreloadTimer();
    this.#cancelOutgoing();
    this.#stopSourceSafe(this.activeSource);
    this.activeSource = null;
    this.#stopUiTicker();
    this._pauseAfterLoad = false;

    // Instant 0ms start if we already decoded this exact track in standby!
    if (usePreloadedIfMatch && this.preloaded && this.preloaded.track.id === track.id) {
      const { buffer, streamInfo } = this.preloaded;
      this.preloaded = null;
      this.#abortPreload();
      this.activeBuffer = buffer;
      this.activeStreamInfo = streamInfo || null;
      this.downloadProgress = 1;
      this.#updateMediaSessionMetadata(track);
      this.#emitDeckChange();
      this.#emitTranscodeChange();
      this.#startActiveBufferAt(0, { fadeInMs: 4 });
      return;
    }

    this.#clearPreloaded();
    this.activeBuffer = null;
    this.activeStreamInfo = null;
    this.pausedOffset = 0;
    this.downloadProgress = 0;
    this.isPlaying = false;
    this.isLoading = true;
    this.#startKeepalive();
    this.#emitPlayState();
    this.#emitTranscodeChange();
    this.#updateMediaSessionMetadata(track);
    this.#updateMediaSessionPositionState();
    this.#emitTimeUpdate();

    const ctrl = new AbortController();
    this._activeFetchCtrl = ctrl;

    try {
      const { buffer, streamInfo } = await this.#fetchAndDecode(track, ctrl.signal, (ratio) => {
        if (gen !== this._loadGen) return;
        this.downloadProgress = ratio;
        this.#emitTimeUpdate();
      });

      if (gen !== this._loadGen) return;
      this._activeFetchCtrl = null;
      this.activeBuffer = buffer;
      this.activeStreamInfo = streamInfo || null;
      this.downloadProgress = 1;
      this.#emitTranscodeChange();
      if (this._pauseAfterLoad) {
        this._pauseAfterLoad = false;
        this.isLoading = false;
        this.isPlaying = false;
        this.#pauseKeepalive();
        this.#emitPlayState();
        this.#updateMediaSessionState('paused');
        this.#updateMediaSessionPositionState();
        this.#emitTimeUpdate();
        return;
      }
      this.#startActiveBufferAt(0, { fadeInMs: 4 });
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (gen !== this._loadGen) return;
      this._activeFetchCtrl = null;
      this.isLoading = false;
      this.isPlaying = false;
      this.#pauseKeepalive();
      this.#emitPlayState();
      this.#emitTranscodeChange();
      this.#updateMediaSessionState('paused');
      this.dispatchEvent(new CustomEvent('error', {
        detail: {
          message: err?.message || 'Failed to load or decode audio track.',
          track,
        },
      }));
    }
  }

  // =========================================================================
  // TRANSPORT CONTROLS
  // =========================================================================

  playTrack(track, queue = null, index = 0) {
    // Unlock AudioContext + keepalive <audio> synchronously inside click gesture (critical for Safari/iOS)
    try {
      this.#ensureAudioContext();
      this.#startKeepalive();
    } catch (err) {
      this.dispatchEvent(new CustomEvent('error', { detail: { message: err.message, track } }));
      return;
    }

    if (Array.isArray(queue) && queue.length > 0) {
      const safeIdx = Math.max(0, Math.min(index, queue.length - 1));
      const chosen = queue[safeIdx];
      this.originalQueue = queue.slice();

      if (this.shuffleEnabled && queue.length > 1) {
        const rest = queue.filter((_, i) => i !== safeIdx);
        shuffleInPlace(rest);
        this.queue = [chosen, ...rest];
        this.currentIndex = 0;
        this.currentTrack = chosen;
      } else {
        this.queue = queue.slice();
        this.currentIndex = safeIdx;
        this.currentTrack = chosen;
      }
    } else {
      this.originalQueue = [track];
      this.queue = [track];
      this.currentIndex = 0;
      this.currentTrack = track;
    }

    this.dispatchEvent(new CustomEvent('trackchange', {
      detail: {
        track: this.currentTrack,
        index: this.currentIndex,
        queue: this.queue,
      },
    }));
    this.#emitQueueChange();

    this.#loadAndPlayCurrent({ usePreloadedIfMatch: true });
  }

  async play() {
    if (!this.currentTrack) return;
    this._pauseAfterLoad = false;
    this.#ensureAudioContext();
    this.#startKeepalive();
    if (this.isPlaying || this.isLoading) return;
    if (this.audioCtx && (this.audioCtx.state === 'suspended' || this.audioCtx.state === 'interrupted')) {
      try {
        await this.audioCtx.resume();
      } catch {
        // continue
      }
    }
    if (this.isPlaying || this.isLoading || !this.currentTrack) return;
    if (this.activeBuffer) {
      this.#startActiveBufferAt(this.pausedOffset, { fadeInMs: 6 });
    } else {
      this.#loadAndPlayCurrent({ usePreloadedIfMatch: true });
    }
  }

  pause() {
    if (!this.isPlaying || !this.audioCtx) {
      if (this.isLoading) {
        this._pauseAfterLoad = true;
      }
      this.#pauseKeepalive();
      return;
    }
    this.pausedOffset = this.#getCurrentTime();
    this.#unscheduleNext();
    this.#clearPreloadTimer();
    this.#cancelOutgoing();
    this.#stopUiTicker();
    this.#pauseKeepalive();

    const now = this.audioCtx.currentTime;
    const src = this.activeSource;
    this.activeSource = null;

    if (this.activeDeck?.gainNode) {
      this.activeDeck.gainNode.gain.cancelScheduledValues(now);
      this.activeDeck.gainNode.gain.setTargetAtTime(0.0, now, 0.004);
    }
    if (src) {
      src.onended = null;
      setTimeout(() => this.#stopSourceSafe(src), 22);
    }

    this.isPlaying = false;
    this.isLoading = false;
    this.#emitPlayState();
    this.#updateMediaSessionState('paused');
    this.#updateMediaSessionPositionState();
    this.#emitTimeUpdate();
  }

  togglePlay() {
    if (!this.currentTrack) return;
    if (this.isPlaying) {
      this.pause();
    } else {
      this.play();
    }
  }

  stop() {
    this._loadGen += 1;
    if (this._activeFetchCtrl) {
      this._activeFetchCtrl.abort();
      this._activeFetchCtrl = null;
    }
    this.#clearPreloaded();
    this.#clearPreloadTimer();
    this.#cancelOutgoing();
    this.#stopSourceSafe(this.activeSource);
    this.activeSource = null;
    this.activeBuffer = null;
    this.activeStreamInfo = null;
    this.#stopUiTicker();
    this._pauseAfterLoad = false;
    this.#pauseKeepalive();

    this.currentTrack = null;
    this.currentIndex = -1;
    this.queue = [];
    this.originalQueue = [];
    this.currentRgInfo = resolveReplayGain({
      track: null,
      settings: this.rgSettings,
      bypassAll: this.dsp.state.bypassAll,
    });
    this.pausedOffset = 0;
    this.downloadProgress = 0;
    this.isPlaying = false;
    this.isLoading = false;

    this.#updateMediaSessionMetadata(null);
    this.#updateMediaSessionState('none');
    this.#updateMediaSessionPositionState();
    this.#emitPlayState();
    this.#emitDeckChange();
    this.#emitDspChange();
    this.#emitTranscodeChange();
    this.#emitQueueChange();
    this.dispatchEvent(new CustomEvent('trackchange', {
      detail: { track: null, index: -1, queue: [] },
    }));
    this.#emitTimeUpdate();
  }

  hasNext() {
    return this.#getNextIndex({ isAutoAdvance: false }) >= 0;
  }

  hasPrev() {
    return this.#getPrevIndex() >= 0;
  }

  playAtIndex(index) {
    if (index < 0 || index >= this.queue.length) return;
    this.#ensureAudioContext();
    this.#startKeepalive();
    this.currentIndex = index;
    this.currentTrack = this.queue[index];
    this.dispatchEvent(new CustomEvent('trackchange', {
      detail: {
        track: this.currentTrack,
        index: this.currentIndex,
        queue: this.queue,
      },
    }));
    this.#emitQueueChange();
    this.#loadAndPlayCurrent({ usePreloadedIfMatch: true });
  }

  next() {
    const nextIdx = this.#getNextIndex({ isAutoAdvance: false });
    if (nextIdx < 0) return;
    this.playAtIndex(nextIdx);
  }

  prev() {
    if (!this.currentTrack) return;
    this.#ensureAudioContext();
    const prevIdx = this.#getPrevIndex();
    if (this.#getCurrentTime() > 3 || prevIdx < 0) {
      this.seek(0);
      return;
    }
    this.playAtIndex(prevIdx);
  }

  // =========================================================================
  // LOOP, SHUFFLE & QUEUE MANAGEMENT
  // =========================================================================

  setRepeatMode(mode) {
    if (!['off', 'all', 'one'].includes(mode)) return;
    this.repeatMode = mode;
    this.#savePlaybackConfig();
    this.#resyncStandbyQueue();
    this.#emitQueueChange();
  }

  cycleRepeatMode() {
    const order = ['off', 'all', 'one'];
    const next = order[(order.indexOf(this.repeatMode) + 1) % order.length];
    this.setRepeatMode(next);
  }

  setShuffle(enabled) {
    const nextVal = Boolean(enabled);
    if (this.shuffleEnabled === nextVal) return;
    this.shuffleEnabled = nextVal;
    this.#savePlaybackConfig();

    if (this.queue.length > 1) {
      if (this.shuffleEnabled) {
        if (this.originalQueue.length !== this.queue.length) {
          this.originalQueue = this.queue.slice();
        }
        const cur = this.currentTrack;
        if (cur && this.currentIndex >= 0) {
          const rest = this.queue.filter((_, i) => i !== this.currentIndex);
          shuffleInPlace(rest);
          this.queue = [cur, ...rest];
          this.currentIndex = 0;
        } else {
          shuffleInPlace(this.queue);
        }
      } else if (this.originalQueue.length > 0) {
        const cur = this.currentTrack;
        this.queue = this.originalQueue.slice();
        if (cur) {
          let idx = this.queue.indexOf(cur);
          if (idx < 0) idx = this.queue.findIndex((t) => t.id === cur.id);
          this.currentIndex = idx >= 0 ? idx : 0;
        }
      }
      this.#refreshActiveReplayGain();
      this.#resyncStandbyQueue();
    }

    this.#emitQueueChange();
  }

  toggleShuffle() {
    this.setShuffle(!this.shuffleEnabled);
  }

  enqueue(tracks, { playNext = false, index = null } = {}) {
    const list = Array.isArray(tracks) ? tracks.filter(Boolean) : tracks ? [tracks] : [];
    if (list.length === 0) return;

    // If queue is empty, start playing immediately
    if (this.queue.length === 0 || !this.currentTrack) {
      this.playTrack(list[0], list, 0);
      return;
    }

    if (typeof index === 'number' && Number.isFinite(index)) {
      const insertAt = Math.max(0, Math.min(Math.floor(index), this.queue.length));
      this.queue.splice(insertAt, 0, ...list);
      if (insertAt <= this.currentIndex) {
        this.currentIndex += list.length;
      }
      if (!this.shuffleEnabled) {
        this.originalQueue = this.queue.slice();
      } else {
        this.originalQueue.push(...list);
      }
    } else if (playNext) {
      const insertAt = Math.max(0, this.currentIndex + 1);
      this.queue.splice(insertAt, 0, ...list);
      const origCurIdx = this.originalQueue.indexOf(this.currentTrack);
      const origInsertAt = origCurIdx >= 0 ? origCurIdx + 1 : this.originalQueue.length;
      this.originalQueue.splice(origInsertAt, 0, ...list);
    } else {
      this.queue.push(...list);
      this.originalQueue.push(...list);
    }

    this.#resyncStandbyQueue();
    this.#emitQueueChange();
  }

  removeFromQueue(index) {
    if (index < 0 || index >= this.queue.length) return;
    const [removed] = this.queue.splice(index, 1);
    const origIdx = this.originalQueue.indexOf(removed);
    if (origIdx >= 0) {
      this.originalQueue.splice(origIdx, 1);
    }

    if (this.queue.length === 0) {
      this.stop();
      return;
    }

    if (index < this.currentIndex) {
      this.currentIndex -= 1;
      this.#resyncStandbyQueue();
      this.#emitQueueChange();
    } else if (index === this.currentIndex) {
      const nextIdx = Math.min(index, this.queue.length - 1);
      this.playAtIndex(nextIdx);
    } else {
      this.#resyncStandbyQueue();
      this.#emitQueueChange();
    }
  }

  moveQueueItem(fromIndex, toIndex) {
    if (
      fromIndex < 0 ||
      fromIndex >= this.queue.length ||
      toIndex < 0 ||
      toIndex >= this.queue.length ||
      fromIndex === toIndex
    ) {
      return;
    }
    const [item] = this.queue.splice(fromIndex, 1);
    this.queue.splice(toIndex, 0, item);

    if (this.currentIndex === fromIndex) {
      this.currentIndex = toIndex;
    } else if (fromIndex < this.currentIndex && toIndex >= this.currentIndex) {
      this.currentIndex -= 1;
    } else if (fromIndex > this.currentIndex && toIndex <= this.currentIndex) {
      this.currentIndex += 1;
    }

    if (!this.shuffleEnabled) {
      this.originalQueue = this.queue.slice();
    }

    this.#resyncStandbyQueue();
    this.#emitQueueChange();
  }

  clearQueue({ keepCurrent = true } = {}) {
    if (!keepCurrent || !this.currentTrack) {
      this.stop();
      return;
    }
    this.queue = [this.currentTrack];
    this.originalQueue = [this.currentTrack];
    this.currentIndex = 0;
    this.#resyncStandbyQueue();
    this.#emitQueueChange();
  }

  seek(seconds) {
    if (!this.currentTrack || !this.activeBuffer) return;
    const dur = this.activeBuffer.duration;
    if (dur <= 0) return;
    const target = clamp(seconds, 0, Math.max(0, dur - 0.01));

    if (this.isPlaying) {
      this.#startActiveBufferAt(target, { fadeInMs: 4 });
    } else {
      this.pausedOffset = target;
      this.#updateMediaSessionPositionState();
      this.#emitTimeUpdate();
    }
  }

  seekBy(deltaSeconds) {
    this.seek(this.#getCurrentTime() + deltaSeconds);
  }

  setVolume(value) {
    const clamped = clamp(Number(value), 0, 1);
    if (Number.isNaN(clamped)) return;
    this.volume = clamped;
    if (clamped > 0 && this.muted) {
      this.muted = false;
    }
    this.#saveVolume(this.volume);
    this.#applyVolume();
  }

  toggleMute() {
    this.muted = !this.muted;
    this.#applyVolume();
  }

  #applyVolume() {
    const effective = this.muted ? 0 : this.volume;
    if (this.masterGain && this.audioCtx) {
      this.masterGain.gain.setTargetAtTime(effective, this.audioCtx.currentTime, 0.015);
    }
    this.dispatchEvent(new CustomEvent('volumechange', {
      detail: { volume: this.volume, muted: this.muted, effective },
    }));
  }

  // =========================================================================
  // AUDIO UPGRADE CONTROLS (Dual-Deck, Speed/Pitch, DSP Rack)
  // =========================================================================

  #applyPitchWorklet() {
    if (!this.audioCtx) return;
    const bypassAll = this.dsp.state.bypassAll;
    if (this.pitchMode === 'independent' && !bypassAll && this.pitchStage.getState().supported) {
      const naturalShift = 12 * Math.log2(this.speed);
      const compensatingShift = this.pitchSemitones - naturalShift;
      this.pitchStage.setSemitones(compensatingShift, { bypass: false });
    } else {
      this.pitchStage.setSemitones(0, { bypass: true });
    }
  }

  setGaplessEnabled(enabled) {
    this.gaplessEnabled = Boolean(enabled);
    this.#savePlaybackConfig();
    if (!this.gaplessEnabled && this.crossfadeSec === 0) {
      this.#clearPreloaded();
    } else {
      this.#maybePreloadNext();
      this.#schedulePreloadedNext();
    }
    this.#emitDeckChange();
    this.#emitDspChange();
  }

  setCrossfade(seconds) {
    this.crossfadeSec = clamp(Math.round(Number(seconds) * 10) / 10, 0, 8);
    this.#savePlaybackConfig();
    this.#unscheduleNext();
    if (this.crossfadeSec > 0 || this.gaplessEnabled) {
      this.#maybePreloadNext();
      this.#schedulePreloadedNext();
    } else {
      this.#clearPreloaded();
    }
    this.#emitDeckChange();
    this.#emitDspChange();
  }

  setPitchMode(mode) {
    const clean = mode === 'independent' ? 'independent' : 'linked';
    this.pitchMode = clean;
    this.#savePlaybackConfig();
    if (clean === 'independent' && this.audioCtx) {
      this.pitchStage.ensureLoaded().then(() => {
        this.#applyPitchWorklet();
        this.#emitDspChange();
      });
    }
    this.#applyPitchWorklet();
    this.#emitDspChange();
  }

  setSpeed(rate) {
    const newRate = clamp(Math.round(Number(rate) * 100) / 100, 0.5, 2.0);
    if (this.isPlaying && this.activeSource && this.audioCtx) {
      const now = this.audioCtx.currentTime;
      const curPos = this.#getCurrentTime();
      this.anchorOffset = curPos;
      this.anchorCtxTime = now;
      this.anchorRate = newRate;
      this.activeSource.playbackRate.setValueAtTime(newRate, now);
    }
    this.speed = newRate;
    this.#savePlaybackConfig();
    this.#applyPitchWorklet();

    // Reschedule preloaded next track for the updated end timestamp
    if (this.scheduledNext) {
      this.#unscheduleNext();
      this.#schedulePreloadedNext();
    }
    this.#schedulePreloadTimer();
    this.#updateMediaSessionPositionState();
    this.#emitDspChange();
  }

  setPitchSemitones(semitones) {
    this.pitchSemitones = clamp(Math.round(Number(semitones) * 10) / 10, -12, 12);
    this.#savePlaybackConfig();
    this.#applyPitchWorklet();
    this.#emitDspChange();
  }

  resetSpeedPitch() {
    this.pitchSemitones = 0;
    this.setSpeed(1.0);
  }

  #applyReplayGainToDeck(deck, { track, buffer, index, smooth = false }) {
    const info = resolveReplayGain({
      track,
      buffer,
      queue: this.queue,
      index,
      settings: this.rgSettings,
      bypassAll: this.dsp.state.bypassAll,
    });

    if (deck?.rgGain && this.audioCtx) {
      const now = this.audioCtx.currentTime;
      deck.rgGain.gain.cancelScheduledValues(now);
      if (smooth) {
        deck.rgGain.gain.setTargetAtTime(info.linearGain, now, 0.015);
      } else {
        deck.rgGain.gain.setValueAtTime(info.linearGain, now);
      }
    }
    return info;
  }

  #refreshActiveReplayGain() {
    this.currentRgInfo = this.#applyReplayGainToDeck(this.activeDeck, {
      track: this.currentTrack,
      buffer: this.activeBuffer,
      index: this.currentIndex,
      smooth: true,
    });

    if (this.scheduledNext) {
      this.scheduledNext.rgInfo = this.#applyReplayGainToDeck(this.scheduledNext.deck, {
        track: this.scheduledNext.track,
        buffer: this.scheduledNext.buffer,
        index: this.currentIndex + 1,
        smooth: false,
      });
    }
  }

  setReplayGainMode(mode) {
    if (!['off', 'album', 'track', 'auto'].includes(mode)) return;
    this.rgSettings.mode = mode;
    if (mode !== 'off') this.dsp.setBypassAll(false);
    saveReplayGainSettings(this.rgSettings);
    this.#refreshActiveReplayGain();
    this.#applyPitchWorklet();
    this.#emitDspChange();
  }

  setReplayGainPreamp(db) {
    this.rgSettings.preampDb = clamp(Math.round(Number(db) * 10) / 10, -12, 12);
    saveReplayGainSettings(this.rgSettings);
    this.#refreshActiveReplayGain();
    this.#emitDspChange();
  }

  setReplayGainFallback(db) {
    this.rgSettings.fallbackDb = clamp(Math.round(Number(db) * 10) / 10, -12, 6);
    saveReplayGainSettings(this.rgSettings);
    this.#refreshActiveReplayGain();
    this.#emitDspChange();
  }

  setReplayGainPreventClipping(enabled) {
    this.rgSettings.preventClipping = Boolean(enabled);
    saveReplayGainSettings(this.rgSettings);
    this.#refreshActiveReplayGain();
    this.#emitDspChange();
  }

  setBypassAllDsp(bypass) {
    this.dsp.setBypassAll(bypass);
    this.#refreshActiveReplayGain();
    this.#applyPitchWorklet();
    this.#emitDspChange();
  }

  setEqEnabled(enabled) {
    this.dsp.setEqEnabled(enabled);
    this.#emitDspChange();
  }

  setPreamp(db) {
    this.dsp.setPreamp(db);
    this.#emitDspChange();
  }

  setEqBand(index, db) {
    this.dsp.setBand(index, db);
    this.#emitDspChange();
  }

  applyEqPreset(presetKey) {
    this.dsp.applyEqPreset(presetKey);
    this.#emitDspChange();
  }

  resetEq() {
    this.dsp.resetEq();
    this.#emitDspChange();
  }

  setReverbEnabled(enabled) {
    this.dsp.setReverbEnabled(enabled);
    this.#emitDspChange();
  }

  setReverbPreset(presetKey) {
    this.dsp.setReverbPreset(presetKey);
    this.#emitDspChange();
  }

  setReverbWet(wet) {
    this.dsp.setReverbWet(wet);
    this.#emitDspChange();
  }

  setReverbDecay(decay) {
    this.dsp.setReverbDecay(decay);
    this.#emitDspChange();
  }

  setLimiterMode(mode) {
    this.dsp.setLimiterMode(mode);
    this.#emitDspChange();
  }

  // =========================================================================
  // STREAM & TRANSCODING CONTROLS (independent of DSP effects / bypass)
  // =========================================================================

  #invalidateStandbyForTranscodeChange() {
    const isRepeatOneSameBuffer =
      this.preloaded && this.activeBuffer && this.preloaded.buffer === this.activeBuffer;
    if (!isRepeatOneSameBuffer) {
      this.#clearPreloaded();
    }
    this.#resyncStandbyQueue();
  }

  setTranscodeFormat(formatId) {
    const next = getTranscodeFormatById(formatId).id;
    if (this.transcodeFormat === next) return;
    this.transcodeFormat = next;
    this.#saveTranscodeConfig();
    this.#invalidateStandbyForTranscodeChange();
    this.#emitTranscodeChange();
  }

  setTranscodeBitrate(bitrateKbps) {
    const next = normalizeTranscodeBitrate(bitrateKbps);
    if (this.transcodeBitrate === next) return;
    this.transcodeBitrate = next;
    this.#saveTranscodeConfig();
    this.#invalidateStandbyForTranscodeChange();
    this.#emitTranscodeChange();
  }

  setAutoFallback(enabled) {
    const next = Boolean(enabled);
    if (this.autoFallback === next) return;
    this.autoFallback = next;
    this.#saveTranscodeConfig();
    this.#invalidateStandbyForTranscodeChange();
    this.#emitTranscodeChange();
  }

  setFallbackFormat(formatId) {
    const next = getFallbackFormatById(formatId).id;
    if (this.fallbackFormat === next) return;
    this.fallbackFormat = next;
    this.#saveTranscodeConfig();
    this.#invalidateStandbyForTranscodeChange();
    this.#emitTranscodeChange();
  }

  getTranscodeState() {
    return {
      format: this.transcodeFormat,
      formatSpec: getTranscodeFormatById(this.transcodeFormat),
      bitrate: this.transcodeBitrate,
      bitrates: TRANSCODE_BITRATES,
      autoFallback: this.autoFallback,
      fallbackFormat: this.fallbackFormat,
      fallbackSpec: getFallbackFormatById(this.fallbackFormat),
      formats: TRANSCODE_FORMATS,
      fallbackFormats: getFallbackFormats(),
      activeStream: this.activeStreamInfo,
      browserSupportsAlac: this._browserSupportsAlac,
    };
  }

  getLimiterReductionDb() {
    return this.dsp.getLimiterReductionDb();
  }

  /**
   * Returns instantaneous stereo L/R peak levels normalized to 0..1 (-48 dBFS .. 0 dBFS).
   * Zero allocations; safe to poll inside requestAnimationFrame.
   */
  getStereoLevels() {
    if (!this.isPlaying || !this.analyserL || !this.analyserR) {
      return { left: 0, right: 0, clipL: false, clipR: false };
    }
    this.analyserL.getFloatTimeDomainData(this._meterBufL);
    this.analyserR.getFloatTimeDomainData(this._meterBufR);

    let peakL = 0;
    let peakR = 0;
    const len = this._meterBufL.length;
    for (let i = 0; i < len; i++) {
      const aL = Math.abs(this._meterBufL[i]);
      const aR = Math.abs(this._meterBufR[i]);
      if (aL > peakL) peakL = aL;
      if (aR > peakR) peakR = aR;
    }

    const toNorm = (p) => {
      if (p <= 0.0001) return 0;
      const db = 20 * Math.log10(p);
      return clamp((db + 48) / 48, 0, 1);
    };

    return {
      left: toNorm(peakL),
      right: toNorm(peakR),
      clipL: peakL >= 0.99,
      clipR: peakR >= 0.99,
    };
  }

  // =========================================================================
  // STATE SNAPSHOTS & EVENTS
  // =========================================================================

  #emitPlayState() {
    this.dispatchEvent(new CustomEvent('playstate', {
      detail: {
        playing: this.isPlaying,
        loading: this.isLoading,
        paused: !this.isPlaying,
      },
    }));
  }

  #emitTimeUpdate() {
    const duration = this.#getActiveDuration();
    const currentTime = this.#getCurrentTime();
    const bufferedEnd = this.activeBuffer
      ? duration
      : duration * this.downloadProgress;

    this.dispatchEvent(new CustomEvent('timeupdate', {
      detail: { currentTime, duration, bufferedEnd },
    }));
  }

  #emitDeckChange() {
    this.dispatchEvent(new CustomEvent('deckchange', {
      detail: this.getDeckState(),
    }));
  }

  #emitDspChange() {
    this.dispatchEvent(new CustomEvent('dspchange', {
      detail: this.getDspState(),
    }));
  }

  #emitTranscodeChange() {
    this.dispatchEvent(new CustomEvent('transcodechange', {
      detail: this.getTranscodeState(),
    }));
  }

  #emitQueueChange() {
    this.dispatchEvent(new CustomEvent('queuechange', {
      detail: this.getQueueState(),
    }));
  }

  getQueueState() {
    return {
      queue: this.queue.slice(),
      currentIndex: this.currentIndex,
      currentTrack: this.currentTrack,
      repeatMode: this.repeatMode,
      shuffleEnabled: this.shuffleEnabled,
      nextIndex: this.#getNextIndex({ isAutoAdvance: true }),
    };
  }

  getDeckState() {
    const track = this.preloaded?.track || this.preloadingTrack || null;
    const ready = Boolean(this.preloaded && !this.preloadingTrack);
    return {
      activeDeckId: this.activeDeck.id,
      preloadedTrack: track,
      preloadReady: ready,
      scheduled: Boolean(this.scheduledNext),
      gaplessEnabled: this.gaplessEnabled,
      crossfadeSec: this.crossfadeSec,
    };
  }

  getDspState() {
    const dspState = this.dsp.getState();
    const pitchStageState = this.pitchStage.getState();
    const linkedSemitones = 12 * Math.log2(this.speed);

    const summaryTags = [];
    if (!dspState.bypassAll && this.rgSettings.mode !== 'off') {
      const rgShort = { album: 'rg:alb', track: 'rg:trk', auto: 'rg:auto' }[this.rgSettings.mode] || 'rg';
      summaryTags.push(rgShort);
    }
    summaryTags.push(...this.dsp.getActiveSummaryTags());
    if (Math.abs(this.speed - 1.0) > 0.005) {
      summaryTags.push(`${this.speed.toFixed(2)}x`);
    }
    if (
      this.pitchMode === 'independent' &&
      !dspState.bypassAll &&
      Math.abs(this.pitchSemitones) > 0.05
    ) {
      const sign = this.pitchSemitones > 0 ? '+' : '';
      summaryTags.push(`${sign}${this.pitchSemitones.toFixed(1)}st`);
    }

    return {
      audioMode: this.audioMode,
      dsp: dspState,
      replayGain: {
        ...this.rgSettings,
        info: this.currentRgInfo,
      },
      gaplessEnabled: this.gaplessEnabled,
      crossfadeSec: this.crossfadeSec,
      pitchMode: this.pitchMode,
      speed: this.speed,
      pitchSemitones: this.pitchSemitones,
      effectivePitchSemitones:
        this.pitchMode === 'linked' ? linkedSemitones : this.pitchSemitones,
      wasm: pitchStageState,
      summaryTags,
    };
  }

  getState() {
    return {
      track: this.currentTrack,
      index: this.currentIndex,
      queue: this.queue,
      playing: this.isPlaying,
      loading: this.isLoading,
      volume: this.volume,
      muted: this.muted,
      audioMode: this.audioMode,
      currentTime: this.#getCurrentTime(),
      duration: this.#getActiveDuration(),
    };
  }

  // =========================================================================
  // MEDIA SESSION
  // =========================================================================

  #initMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const handlers = [
      ['play', () => this.play()],
      ['pause', () => this.pause()],
      ['stop', () => this.pause()],
      ['previoustrack', () => this.prev()],
      ['nexttrack', () => this.next()],
      ['seekbackward', (d) => this.seekBy(-(d?.seekOffset || 10))],
      ['seekforward', (d) => this.seekBy(d?.seekOffset || 10)],
      ['seekto', (d) => { if (d?.seekTime != null) this.seek(d.seekTime); }],
    ];
    for (const [action, fn] of handlers) {
      try {
        navigator.mediaSession.setActionHandler(action, fn);
      } catch {
        // ignore unsupported handlers
      }
    }
  }

  #resolveMediaUrl(url) {
    if (!url) return '';
    try {
      return new URL(url, window.location.href).href;
    } catch {
      return url;
    }
  }

  #updateMediaSessionMetadata(track) {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    if (!track) {
      try {
        navigator.mediaSession.metadata = null;
      } catch {
        // ignore
      }
      return;
    }

    const artwork = [];
    if (track.coverArt) {
      const art300 = this.#resolveMediaUrl(this.api.getCoverArtUrl(track.coverArt, 300));
      const art512 = this.#resolveMediaUrl(this.api.getCoverArtUrl(track.coverArt, 512));
      if (art300) artwork.push({ src: art300, sizes: '300x300', type: 'image/jpeg' });
      if (art512) artwork.push({ src: art512, sizes: '512x512', type: 'image/jpeg' });
    } else {
      const fallback512 = this.#resolveMediaUrl('icons/icon-512.png?v=0.6.10');
      const fallbackFull = this.#resolveMediaUrl('icons/empicon.png');
      if (fallback512) artwork.push({ src: fallback512, sizes: '512x512', type: 'image/png' });
      if (fallbackFull) artwork.push({ src: fallbackFull, sizes: '1024x1024', type: 'image/png' });
    }

    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title || 'Unknown Track',
        artist: track.artist || '',
        album: track.album || '',
        artwork,
      });
    } catch {
      // ignore
    }
  }

  #updateMediaSessionPositionState() {
    if (
      !('mediaSession' in navigator) ||
      typeof navigator.mediaSession.setPositionState !== 'function'
    ) {
      return;
    }
    if (!this.currentTrack) {
      try {
        navigator.mediaSession.setPositionState();
      } catch {
        // ignore
      }
      return;
    }
    const duration = this.#getActiveDuration();
    if (!Number.isFinite(duration) || duration <= 0) return;
    const position = clamp(this.#getCurrentTime(), 0, duration);
    const playbackRate = clamp(Number(this.speed) || 1.0, 0.25, 4.0);
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate,
        position,
      });
    } catch {
      // ignore
    }
  }

  #updateMediaSessionState(state) {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = state;
    } catch {
      // ignore
    }
  }
}
