#!/usr/bin/env node
/**
 * Unit tests for the lyrics request cache on the API client.
 *
 *   node --test scripts/test-api-lyrics.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { NavidromeAPI } from '../js/api.js';

function body(text) {
  return {
    lyricsList: {
      structuredLyrics: [
        { synced: true, line: [{ start: 0, value: text }] },
      ],
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('deduplicates in-flight lyrics requests and caches the result', async () => {
  const api = new NavidromeAPI();
  let calls = 0;
  api.request = async () => {
    calls += 1;
    return body('cached line');
  };

  const [first, second] = await Promise.all([
    api.getLyricsBySongId('song-1'),
    api.getLyricsBySongId('song-1'),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(first, second);
  assert.equal(first.lines[0].text, 'cached line');

  const third = await api.getLyricsBySongId('song-1');
  assert.equal(calls, 1);
  assert.equal(third.lines[0].text, 'cached line');
});

test('a force refresh bypasses the cached entry', async () => {
  const api = new NavidromeAPI();
  let calls = 0;
  api.request = async () => {
    calls += 1;
    return body(`line ${calls}`);
  };

  await api.getLyricsBySongId('song-1');
  const fresh = await api.getLyricsBySongId('song-1', { forceRefresh: true });
  assert.equal(calls, 2);
  assert.equal(fresh.lines[0].text, 'line 2');

  const cached = await api.getLyricsBySongId('song-1');
  assert.equal(calls, 2);
  assert.equal(cached.lines[0].text, 'line 2');
});

test('clearCache forgets results and does not let old requests repopulate it', async () => {
  const api = new NavidromeAPI();
  const pending = deferred();
  let calls = 0;
  api.request = () => {
    calls += 1;
    return calls === 1 ? pending.promise : Promise.resolve(body('new line'));
  };

  const oldRequest = api.getLyricsBySongId('song-1');
  api.clearCache();
  pending.resolve(body('stale line'));
  await oldRequest;

  const fresh = await api.getLyricsBySongId('song-1');
  assert.equal(calls, 2);
  assert.equal(fresh.lines[0].text, 'new line');
});

test('a late response from an older force refresh cannot overwrite newer data', async () => {
  const api = new NavidromeAPI();
  const first = deferred();
  const second = deferred();
  const pending = [first, second];
  api.request = () => pending.shift().promise;

  const stalePromise = api.getLyricsBySongId('song-1');
  const freshPromise = api.getLyricsBySongId('song-1', { forceRefresh: true });

  second.resolve(body('fresh line'));
  await freshPromise;

  first.resolve(body('stale line'));
  await stalePromise;

  assert.equal(pending.length, 0);
  const cached = await api.getLyricsBySongId('song-1');
  assert.equal(cached.lines[0].text, 'fresh line');
});

test('network failures are not cached', async () => {
  const api = new NavidromeAPI();
  let calls = 0;
  api.request = async () => {
    calls += 1;
    throw new Error('boom');
  };

  await assert.rejects(() => api.getLyricsBySongId('song-1'), /boom/);
  await assert.rejects(() => api.getLyricsBySongId('song-1'), /boom/);
  assert.equal(calls, 2);
});

test('an empty song id does not hit the server', async () => {
  const api = new NavidromeAPI();
  let calls = 0;
  api.request = async () => {
    calls += 1;
    return body('unexpected');
  };

  assert.equal(await api.getLyricsBySongId(''), null);
  assert.equal(await api.getLyricsBySongId(null), null);
  assert.equal(calls, 0);
});
