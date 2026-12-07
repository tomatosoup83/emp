/**
 * OpenSubsonic / Navidrome ReplayGain calculator and state manager.
 *
 * Pure and UI-agnostic so both desktop Copyparty UI and future 10-foot TV UI
 * share identical loudness normalization behavior.
 */

const STORAGE_KEY = 'emp_replaygain_v1';
const VALID_MODES = new Set(['off', 'album', 'track', 'auto']);
const bufferPeakCache = new WeakMap();

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function dbToLinear(db) {
  return Math.pow(10, db / 20);
}

export function linearToDb(linear) {
  if (linear <= 0) return -Infinity;
  return 20 * Math.log10(linear);
}

/**
 * Measures the true sample peak of a decoded AudioBuffer (cached via WeakMap).
 */
export function measureBufferPeak(audioBuffer) {
  if (!audioBuffer || typeof audioBuffer.getChannelData !== 'function') return null;
  if (bufferPeakCache.has(audioBuffer)) {
    return bufferPeakCache.get(audioBuffer);
  }
  let peak = 0;
  const channels = audioBuffer.numberOfChannels || 0;
  for (let ch = 0; ch < channels; ch++) {
    const data = audioBuffer.getChannelData(ch);
    for (let i = 0; i < data.length; i++) {
      const a = Math.abs(data[i]);
      if (a > peak) peak = a;
    }
  }
  const result = peak > 0 ? peak : null;
  bufferPeakCache.set(audioBuffer, result);
  return result;
}

export function createDefaultReplayGainSettings() {
  return {
    mode: 'album',          // 'off' | 'album' | 'track' | 'auto'
    preampDb: 0.0,          // -12 .. +12 dB (applied to tagged tracks)
    fallbackDb: -6.0,       // -12 .. +6 dB (applied to untagged tracks)
    preventClipping: true,  // clamp linearGain * peak <= 1.0
  };
}

export function loadReplayGainSettings() {
  const defaults = createDefaultReplayGainSettings();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const p = JSON.parse(raw);
    return {
      mode: VALID_MODES.has(p.mode) ? p.mode : defaults.mode,
      preampDb: clamp(Number(p.preampDb ?? defaults.preampDb) || 0, -12, 12),
      fallbackDb: clamp(Number(p.fallbackDb ?? defaults.fallbackDb) || 0, -12, 6),
      preventClipping: p.preventClipping !== undefined ? Boolean(p.preventClipping) : true,
    };
  } catch {
    return defaults;
  }
}

export function saveReplayGainSettings(settings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage errors
  }
}

function shouldPreferAlbum(queue, index, track) {
  if (!Array.isArray(queue) || queue.length <= 1 || !track?.albumId) return false;
  const prev = index > 0 ? queue[index - 1] : null;
  const next = index >= 0 && index < queue.length - 1 ? queue[index + 1] : null;
  return Boolean(
    (prev && prev.albumId && prev.albumId === track.albumId) ||
    (next && next.albumId && next.albumId === track.albumId)
  );
}

/**
 * Resolves the exact ReplayGain multiplier and diagnostic info for a track.
 */
export function resolveReplayGain({
  track,
  buffer = null,
  queue = [],
  index = -1,
  settings,
  bypassAll = false,
}) {
  const cfg = settings || createDefaultReplayGainSettings();

  if (bypassAll) {
    return {
      linearGain: 1.0,
      appliedDb: 0,
      rawTargetDb: null,
      source: 'bypassed',
      peak: null,
      peakSource: null,
      clampedDb: 0,
      baseGainDb: 0,
    };
  }

  if (cfg.mode === 'off' || !track) {
    return {
      linearGain: 1.0,
      appliedDb: 0,
      rawTargetDb: null,
      source: 'off',
      peak: null,
      peakSource: null,
      clampedDb: 0,
      baseGainDb: 0,
    };
  }

  const rg = track.replayGain || null;
  const hasAlbum = rg && rg.albumGain !== null && rg.albumGain !== undefined;
  const hasTrack = rg && rg.trackGain !== null && rg.trackGain !== undefined;
  const baseGainDb = rg && rg.baseGain !== null && rg.baseGain !== undefined ? rg.baseGain : 0;

  const preferAlbum =
    cfg.mode === 'album' ||
    (cfg.mode === 'auto' && shouldPreferAlbum(queue, index, track));

  let source = 'fallback';
  let rawTargetDb = null;
  let tagPeak = null;
  let gainDb = 0;

  if (preferAlbum && hasAlbum) {
    source = 'album';
    rawTargetDb = rg.albumGain;
    tagPeak = rg.albumPeak ?? rg.trackPeak ?? null;
    gainDb = rg.albumGain - baseGainDb + cfg.preampDb;
  } else if (!preferAlbum && hasTrack) {
    source = 'track';
    rawTargetDb = rg.trackGain;
    tagPeak = rg.trackPeak ?? rg.albumPeak ?? null;
    gainDb = rg.trackGain - baseGainDb + cfg.preampDb;
  } else if (hasTrack) {
    source = 'track';
    rawTargetDb = rg.trackGain;
    tagPeak = rg.trackPeak ?? rg.albumPeak ?? null;
    gainDb = rg.trackGain - baseGainDb + cfg.preampDb;
  } else if (hasAlbum) {
    source = 'album';
    rawTargetDb = rg.albumGain;
    tagPeak = rg.albumPeak ?? rg.trackPeak ?? null;
    gainDb = rg.albumGain - baseGainDb + cfg.preampDb;
  } else if (rg && rg.fallbackGain !== null && rg.fallbackGain !== undefined) {
    source = 'server-fallback';
    rawTargetDb = rg.fallbackGain;
    tagPeak = rg.trackPeak ?? rg.albumPeak ?? null;
    gainDb = rg.fallbackGain - baseGainDb;
  } else {
    source = 'fallback';
    rawTargetDb = cfg.fallbackDb;
    gainDb = cfg.fallbackDb;
  }

  // Guard extreme gain values (-36 dB .. +24 dB)
  gainDb = clamp(gainDb, -36, 24);
  let linearGain = dbToLinear(gainDb);

  // Peak clip prevention (use tag peak first, else measure decoded AudioBuffer peak)
  let peak = tagPeak;
  let peakSource = tagPeak ? 'tag' : null;
  let clampedDb = 0;

  if (cfg.preventClipping) {
    if (!peak && buffer) {
      peak = measureBufferPeak(buffer);
      if (peak) peakSource = 'buffer';
    }
    if (peak && peak > 0 && linearGain * peak > 1.0) {
      const unclampedDb = linearToDb(linearGain);
      linearGain = 1.0 / peak;
      clampedDb = linearToDb(linearGain) - unclampedDb; // negative dB
    }
  }

  return {
    linearGain,
    appliedDb: linearToDb(linearGain),
    rawTargetDb,
    source,
    peak,
    peakSource,
    clampedDb,
    baseGainDb,
  };
}
