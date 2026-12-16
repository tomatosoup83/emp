#!/usr/bin/env node
/**
 * Unit tests for structured lyrics normalization and active-line lookup.
 *
 *   node --test scripts/test-lyrics.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeLyricsResponse,
  pickActiveLyricIndex,
} from '../js/lyrics.js';

function response(structuredLyrics) {
  return { lyricsList: { structuredLyrics } };
}

test('prefers a synced entry over an unsynced alternative', () => {
  const lyrics = normalizeLyricsResponse(response([
    {
      synced: false,
      line: [{ value: 'plain line' }],
    },
    {
      synced: true,
      line: [
        { start: 1000, value: 'first synced line' },
        { start: 3000, value: 'second synced line' },
      ],
    },
  ]));

  assert.equal(lyrics.synced, true);
  assert.deepEqual(lyrics.lines, [
    { startMs: 1000, text: 'first synced line' },
    { startMs: 3000, text: 'second synced line' },
  ]);
});

test('falls back to unsynced lyrics and discards unusable timings', () => {
  const lyrics = normalizeLyricsResponse(response([
    {
      synced: false,
      line: [
        { start: 1000, value: 'plain one' },
        { start: 2000, value: 'plain two' },
      ],
    },
  ]));

  assert.equal(lyrics.synced, false);
  assert.deepEqual(lyrics.lines, [
    { startMs: null, text: 'plain one' },
    { startMs: null, text: 'plain two' },
  ]);
});

test('applies offsets with positive values making lyrics appear sooner', () => {
  const lyrics = normalizeLyricsResponse(response([
    {
      synced: true,
      offset: 100,
      line: [
        { start: 2000, value: 'a' },
        { start: 5000, value: 'b' },
      ],
    },
  ]));

  assert.deepEqual(lyrics.lines.map((line) => line.startMs), [1900, 4900]);
  assert.equal(pickActiveLyricIndex(lyrics, 1899), -1);
  assert.equal(pickActiveLyricIndex(lyrics, 1900), 0);
});

test('supports negative offsets, which delay lyrics', () => {
  const lyrics = normalizeLyricsResponse(response([
    {
      synced: true,
      offset: -250,
      line: [{ start: 1000, value: 'late line' }],
    },
  ]));

  assert.equal(lyrics.lines[0].startMs, 1250);
  assert.equal(pickActiveLyricIndex(lyrics, 1249), -1);
  assert.equal(pickActiveLyricIndex(lyrics, 1250), 0);
});

test('sorts synchronized lines by effective start time', () => {
  const lyrics = normalizeLyricsResponse(response([
    {
      synced: true,
      line: [
        { start: 5000, value: 'third' },
        { start: 1000, value: 'first' },
        { start: 3000, value: 'second' },
      ],
    },
  ]));

  assert.deepEqual(lyrics.lines.map((line) => line.text), ['first', 'second', 'third']);
});

test('downgrades a synced entry when any line lacks a timestamp', () => {
  const lyrics = normalizeLyricsResponse(response([
    {
      synced: true,
      line: [
        { start: 1000, value: 'timed' },
        { value: 'untimed' },
      ],
    },
  ]));

  assert.equal(lyrics.synced, false);
  assert.deepEqual(lyrics.lines.map((line) => line.startMs), [null, null]);
});

test('returns null when the response has no usable lyrics', () => {
  assert.equal(normalizeLyricsResponse({}), null);
  assert.equal(normalizeLyricsResponse({ lyricsList: {} }), null);
  assert.equal(normalizeLyricsResponse(response([{ synced: true, line: [] }])), null);
  assert.equal(normalizeLyricsResponse(response([{ synced: true, line: [{ start: 0, value: '   ' }] }])), null);
});

test('finds the latest line that has started and handles seeks past the end', () => {
  const lyrics = normalizeLyricsResponse(response([
    {
      synced: true,
      line: [
        { start: 1000, value: 'one' },
        { start: 3000, value: 'two' },
        { start: 5000, value: 'three' },
      ],
    },
  ]));

  assert.equal(pickActiveLyricIndex(lyrics, 0), -1);
  assert.equal(pickActiveLyricIndex(lyrics, 999), -1);
  assert.equal(pickActiveLyricIndex(lyrics, 1000), 0);
  assert.equal(pickActiveLyricIndex(lyrics, 2999), 0);
  assert.equal(pickActiveLyricIndex(lyrics, 3000), 1);
  assert.equal(pickActiveLyricIndex(lyrics, 4999), 1);
  assert.equal(pickActiveLyricIndex(lyrics, 5000), 2);
  assert.equal(pickActiveLyricIndex(lyrics, 999999), 2);
  // Seeking backwards moves the highlight back too.
  assert.equal(pickActiveLyricIndex(lyrics, 1500), 0);
});

test('uses the last line for repeated timestamps', () => {
  const lyrics = normalizeLyricsResponse(response([
    {
      synced: true,
      line: [
        { start: 0, value: 'one' },
        { start: 2000, value: 'two-a' },
        { start: 2000, value: 'two-b' },
        { start: 4000, value: 'three' },
      ],
    },
  ]));

  assert.equal(pickActiveLyricIndex(lyrics, 0), 0);
  assert.equal(pickActiveLyricIndex(lyrics, 1999), 0);
  assert.equal(pickActiveLyricIndex(lyrics, 2000), 2);
  assert.equal(pickActiveLyricIndex(lyrics, 3999), 2);
  assert.equal(pickActiveLyricIndex(lyrics, 4000), 3);
});

test('never activates lines for unsynced lyrics', () => {
  const lyrics = normalizeLyricsResponse(response([
    { synced: false, line: [{ value: 'one' }, { value: 'two' }] },
  ]));

  assert.equal(pickActiveLyricIndex(lyrics, 0), -1);
  assert.equal(pickActiveLyricIndex(lyrics, 999999), -1);
});

test('keeps blank lines only as part of a lyric block', () => {
  const withBlank = normalizeLyricsResponse(response([
    {
      synced: true,
      line: [
        { start: 0, value: 'verse' },
        { start: 1000, value: '' },
        { start: 2000, value: 'chorus' },
      ],
    },
  ]));

  assert.equal(withBlank.lines.length, 3);
  assert.equal(withBlank.lines[1].text, '');

  const onlyBlank = normalizeLyricsResponse(response([
    { synced: true, line: [{ start: 0, value: '' }] },
  ]));
  assert.equal(onlyBlank, null);
});
