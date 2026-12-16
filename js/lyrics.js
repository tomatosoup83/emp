/**
 * Normalization and timing helpers for OpenSubsonic structured lyrics.
 *
 * Navidrome returns getLyricsBySongId as a lyricsList containing one or more
 * structuredLyrics entries. Timing values and the optional offset are in
 * milliseconds; a positive offset means the lyrics should appear sooner.
 */

function asArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function parseOptionalNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const offsetMs = parseOptionalNumber(raw.offset) ?? 0;
  const rawLines = asArray(raw.line);
  const lines = [];
  let hasText = false;

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i];
    if (!rawLine || typeof rawLine !== 'object') continue;
    const text = rawLine.value === undefined || rawLine.value === null
      ? ''
      : String(rawLine.value);
    if (text.trim()) hasText = true;

    const start = parseOptionalNumber(rawLine.start);
    lines.push({
      startMs: start === null ? null : start - offsetMs,
      text,
      order: i,
    });
  }

  if (!hasText || lines.length === 0) return null;

  // A synced entry is only useful when every line has a usable timestamp.
  const synced = Boolean(raw.synced) && lines.every((line) => line.startMs !== null);

  if (synced) {
    lines.sort((a, b) => a.startMs - b.startMs || a.order - b.order);
  } else {
    // Never leave stray timings on plain lyrics: the UI must not try to
    // highlight a line when the server did not mark the entry as synced.
    for (const line of lines) line.startMs = null;
  }

  return {
    synced,
    lines: lines.map((line) => ({ startMs: line.startMs, text: line.text })),
  };
}

/**
 * Picks the best structuredLyrics entry from a Subsonic response body and
 * returns { synced, lines: [{ startMs, text }] }, or null when none exist.
 * A synced entry always wins over an unsynced alternative.
 */
export function normalizeLyricsResponse(body) {
  const entries = asArray(body?.lyricsList?.structuredLyrics)
    .map(normalizeEntry)
    .filter(Boolean);

  if (entries.length === 0) return null;
  return entries.find((entry) => entry.synced) || entries[0];
}

/**
 * Returns the index of the latest synchronized line whose start time has
 * passed, or -1 before the first line / for unsynced lyrics.
 */
export function pickActiveLyricIndex(lyrics, positionMs) {
  if (!lyrics || !lyrics.synced || !Array.isArray(lyrics.lines)) return -1;
  if (!Number.isFinite(positionMs) || lyrics.lines.length === 0) return -1;

  let low = 0;
  let high = lyrics.lines.length - 1;
  let active = -1;

  while (low <= high) {
    const mid = (low + high) >> 1;
    const start = lyrics.lines[mid]?.startMs;
    if (!Number.isFinite(start)) return -1;
    if (start <= positionMs) {
      active = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return active;
}
