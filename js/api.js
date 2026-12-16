import { md5 } from './md5.js';
import { normalizeLyricsResponse } from './lyrics.js';

const STORAGE_KEY = 'emp_navidrome_auth_v1';
const API_VERSION = '1.16.1';
const CLIENT_NAME = 'emp';

function asArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function parseOptionalNumber(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function parseReplayGain(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const trackGain = parseOptionalNumber(raw.trackGain);
  const albumGain = parseOptionalNumber(raw.albumGain);
  const trackPeakRaw = parseOptionalNumber(raw.trackPeak);
  const albumPeakRaw = parseOptionalNumber(raw.albumPeak);
  const baseGain = parseOptionalNumber(raw.baseGain);
  const fallbackGain = parseOptionalNumber(raw.fallbackGain);

  const trackPeak = trackPeakRaw !== null && trackPeakRaw > 0 ? trackPeakRaw : null;
  const albumPeak = albumPeakRaw !== null && albumPeakRaw > 0 ? albumPeakRaw : null;

  if (
    trackGain === null &&
    albumGain === null &&
    trackPeak === null &&
    albumPeak === null &&
    baseGain === null &&
    fallbackGain === null
  ) {
    return null;
  }

  return { trackGain, albumGain, trackPeak, albumPeak, baseGain, fallbackGain };
}

function randomSalt(length = 12) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(length);
  if (globalThis.crypto && globalThis.crypto.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let out = '';
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export function getDesktopRuntime() {
  const rt = typeof window !== 'undefined' ? window.__EMP_DESKTOP__ : null;
  return rt && rt.proxyBase && rt.token ? rt : null;
}

export function normalizeBaseUrl(rawUrl) {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed || trimmed === '/') return '';
  return trimmed.replace(/\/+$/, '');
}

/**
 * Decoupled OpenSubsonic / Navidrome API client.
 * Communicates state changes via EventTarget so any UI (desktop or 10-foot TV)
 * can subscribe independently.
 */
export class NavidromeAPI extends EventTarget {
  constructor() {
    super();
    this.session = null; // { baseUrl, username, salt, token }
    this.serverInfo = null; // { type, serverVersion, openSubsonic }
    this.cache = {
      artists: null,
      artistById: new Map(),
      albumById: new Map(),
      lyricsBySongId: new Map(),
      lyricsRequests: new Map(),
    };
    this._cacheEpoch = 0;
  }

  loadSavedSession() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.username && parsed.salt && parsed.token) {
        this.session = {
          baseUrl: normalizeBaseUrl(parsed.baseUrl),
          username: parsed.username,
          salt: parsed.salt,
          token: parsed.token,
        };
        return this.session;
      }
    } catch {
      // Ignore corrupt storage
    }
    return null;
  }

  saveSession(session) {
    this.session = session;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
    } catch {
      // Storage may be unavailable in private browsing
    }
  }

  clearCache() {
    this._cacheEpoch += 1;
    this.cache.artists = null;
    this.cache.artistById.clear();
    this.cache.albumById.clear();
    this.cache.lyricsBySongId.clear();
    this.cache.lyricsRequests.clear();
  }

  isAuthenticated() {
    return Boolean(this.session && this.session.username && this.session.token);
  }

  isDesktop() {
    return Boolean(getDesktopRuntime());
  }

  isSameOrigin() {
    if (getDesktopRuntime()) return true;
    const base = this.session?.baseUrl || '';
    if (!base) return true;
    try {
      return new URL(base, window.location.href).origin === window.location.origin;
    } catch {
      return false;
    }
  }

  getDisplayHost() {
    if (!this.session?.baseUrl) {
      return window.location.host || 'same-origin';
    }
    try {
      return new URL(this.session.baseUrl).host;
    } catch {
      return this.session.baseUrl;
    }
  }

  /**
   * Authenticates against Navidrome using OpenSubsonic salted MD5 token auth.
   * Validates via /rest/ping before persisting the session.
   */
  async login(baseUrl, username, password) {
    const cleanBase = normalizeBaseUrl(baseUrl);
    const cleanUser = (username || '').trim();
    if (getDesktopRuntime()) {
      if (!cleanBase) {
        throw new Error('Server URL is required in desktop mode (e.g. http://192.168.1.50:4533).');
      }
      if (!/^https?:\/\//i.test(cleanBase)) {
        throw new Error('Server URL must start with http:// or https://.');
      }
    }
    if (!cleanUser) {
      throw new Error('Username is required.');
    }
    if (!password) {
      throw new Error('Password is required.');
    }

    const salt = randomSalt(12);
    const token = md5(password + salt);
    const candidate = { baseUrl: cleanBase, username: cleanUser, salt, token };

    const data = await this.#requestWithSession(candidate, 'ping');
    this.clearCache();
    this.saveSession(candidate);
    this.serverInfo = {
      type: data.type || 'navidrome',
      serverVersion: data.serverVersion || '',
      version: data.version || API_VERSION,
      openSubsonic: Boolean(data.openSubsonic),
    };

    this.dispatchEvent(new CustomEvent('authchange', {
      detail: { authenticated: true, session: this.session, serverInfo: this.serverInfo },
    }));
    return this.serverInfo;
  }

  async verifySavedSession() {
    if (!this.session) return false;
    try {
      const data = await this.#requestWithSession(this.session, 'ping');
      this.serverInfo = {
        type: data.type || 'navidrome',
        serverVersion: data.serverVersion || '',
        version: data.version || API_VERSION,
        openSubsonic: Boolean(data.openSubsonic),
      };
      this.dispatchEvent(new CustomEvent('authchange', {
        detail: { authenticated: true, session: this.session, serverInfo: this.serverInfo },
      }));
      return true;
    } catch (err) {
      this.dispatchEvent(new CustomEvent('error', { detail: { error: err } }));
      return false;
    }
  }

  logout() {
    this.session = null;
    this.serverInfo = null;
    this.clearCache();
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
    this.dispatchEvent(new CustomEvent('authchange', {
      detail: { authenticated: false, session: null, serverInfo: null },
    }));
  }

  buildUrl(endpoint, params = {}, { includeJson = true, session = this.session } = {}) {
    if (!session) {
      throw new Error('Not logged in.');
    }
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') {
        query.set(k, String(v));
      }
    }
    query.set('u', session.username);
    query.set('t', session.token);
    query.set('s', session.salt);
    query.set('v', API_VERSION);
    query.set('c', CLIENT_NAME);
    if (includeJson) {
      query.set('f', 'json');
    }

    const desktop = getDesktopRuntime();
    if (desktop && session.baseUrl) {
      query.set('_emp_base', session.baseUrl);
      query.set('_emp_tok', desktop.token);
      return `${desktop.proxyBase}/rest/${endpoint}?${query.toString()}`;
    }

    const prefix = session.baseUrl ? `${session.baseUrl}/rest` : '/rest';
    return `${prefix}/${endpoint}?${query.toString()}`;
  }

  getStreamUrl(songId, { format = 'raw', maxBitRate = null } = {}) {
    const params = {
      id: songId,
      format: format || 'raw',
    };
    if (maxBitRate !== null && maxBitRate !== undefined && Number(maxBitRate) > 0) {
      params.maxBitRate = Math.round(Number(maxBitRate));
    }
    return this.buildUrl('stream', params, { includeJson: false });
  }

  getCoverArtUrl(coverArtId, size = 300) {
    if (!coverArtId) return '';
    return this.buildUrl('getCoverArt', { id: coverArtId, size }, { includeJson: false });
  }

  /**
   * Fetches structured lyrics for a song from Navidrome's OpenSubsonic
   * getLyricsBySongId extension. Returns normalized { synced, lines } data,
   * or null when the server has no lyrics for the track.
   */
  async getLyricsBySongId(songId, { forceRefresh = false } = {}) {
    const key = String(songId ?? '').trim();
    if (!key) return null;

    if (!forceRefresh && this.cache.lyricsBySongId.has(key)) {
      return this.cache.lyricsBySongId.get(key);
    }
    if (!forceRefresh && this.cache.lyricsRequests.has(key)) {
      return this.cache.lyricsRequests.get(key);
    }

    const epoch = this._cacheEpoch;
    const request = this.request('getLyricsBySongId', { id: key })
      .then((body) => normalizeLyricsResponse(body))
      .then((lyrics) => {
        if (
          this._cacheEpoch === epoch &&
          this.cache.lyricsRequests.get(key) === request
        ) {
          this.cache.lyricsBySongId.set(key, lyrics);
        }
        return lyrics;
      })
      .finally(() => {
        if (
          this._cacheEpoch === epoch &&
          this.cache.lyricsRequests.get(key) === request
        ) {
          this.cache.lyricsRequests.delete(key);
        }
      });

    this.cache.lyricsRequests.set(key, request);
    return request;
  }

  /**
   * Reports playback to the server via OpenSubsonic scrobble.
   * submission=false registers "now playing"; submission=true files a play.
   * `time` (ms since epoch) is used by servers to timestamp submitted plays.
   */
  async scrobble(songId, { submission = true, time = null } = {}) {
    const params = {
      id: songId,
      submission: submission ? 'true' : 'false',
    };
    if (time !== null && time !== undefined) {
      params.time = Math.round(Number(time));
    }
    return this.request('scrobble', params);
  }

  async #requestWithSession(session, endpoint, params = {}) {
    const url = this.buildUrl(endpoint, params, { includeJson: true, session });
    let response;
    try {
      response = await fetch(url, { method: 'GET', credentials: 'omit' });
    } catch (networkErr) {
      const target = session.baseUrl || window.location.origin;
      throw new Error(`Could not reach ${target}. Check server URL, network, or CORS settings.`);
    }

    if (!response.ok) {
      if (getDesktopRuntime() && response.status === 502) {
        const detail = await response.text().catch(() => '');
        if (detail) throw new Error(detail);
      }
      throw new Error(`Server returned HTTP ${response.status} ${response.statusText}`);
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error('Server did not return valid OpenSubsonic JSON.');
    }

    const body = payload && payload['subsonic-response'];
    if (!body) {
      throw new Error('Unexpected API response format.');
    }
    if (body.status !== 'ok') {
      const code = body.error?.code;
      const msg = body.error?.message || 'OpenSubsonic request failed.';
      const err = new Error(code ? `${msg} (code ${code})` : msg);
      err.code = code;
      throw err;
    }
    return body;
  }

  async request(endpoint, params = {}) {
    return this.#requestWithSession(this.session, endpoint, params);
  }

  /**
   * Returns all artists sorted by name, cached for fast tree/breadcrumb navigation.
   */
  async getArtists({ forceRefresh = false } = {}) {
    if (!forceRefresh && this.cache.artists) {
      return this.cache.artists;
    }
    const body = await this.request('getArtists');
    const indexes = asArray(body.artists?.index);
    const artists = [];
    for (const idx of indexes) {
      for (const artist of asArray(idx.artist)) {
        artists.push({
          id: String(artist.id),
          name: artist.name || 'Unknown Artist',
          albumCount: Number(artist.albumCount || 0),
          coverArt: artist.coverArt || '',
          index: idx.name || '#',
        });
      }
    }
    this.cache.artists = artists;
    return artists;
  }

  /**
   * Returns an artist and their albums.
   */
  async getArtist(artistId, { forceRefresh = false } = {}) {
    const key = String(artistId);
    if (!forceRefresh && this.cache.artistById.has(key)) {
      return this.cache.artistById.get(key);
    }
    const body = await this.request('getArtist', { id: key });
    const raw = body.artist;
    if (!raw) {
      throw new Error('Artist not found.');
    }
    const albums = asArray(raw.album).map((alb) => ({
      id: String(alb.id),
      name: alb.name || alb.title || 'Untitled Album',
      artist: alb.artist || raw.name || 'Unknown Artist',
      artistId: String(alb.artistId || raw.id),
      coverArt: alb.coverArt || '',
      songCount: Number(alb.songCount || 0),
      duration: Number(alb.duration || 0),
      year: alb.year ? Number(alb.year) : null,
      genre: alb.genre || '',
      created: alb.created || '',
    }));

    const artist = {
      id: String(raw.id),
      name: raw.name || 'Unknown Artist',
      albumCount: Number(raw.albumCount ?? albums.length),
      coverArt: raw.coverArt || '',
      albums,
    };
    this.cache.artistById.set(key, artist);
    return artist;
  }

  /**
   * Returns an album and its ordered tracks.
   */
  async getAlbum(albumId, { forceRefresh = false } = {}) {
    const key = String(albumId);
    if (!forceRefresh && this.cache.albumById.has(key)) {
      return this.cache.albumById.get(key);
    }
    const body = await this.request('getAlbum', { id: key });
    const raw = body.album;
    if (!raw) {
      throw new Error('Album not found.');
    }

    const albumCoverArt = raw.coverArt || '';
    const discMetaMap = new Map();
    for (const dt of asArray(raw.discTitles)) {
      if (!dt || typeof dt !== 'object') continue;
      const discNum = parseOptionalNumber(dt.disc);
      if (discNum === null) continue;
      discMetaMap.set(discNum, {
        disc: discNum,
        title: typeof dt.title === 'string' ? dt.title.trim() : '',
        coverArt: typeof dt.coverArt === 'string' ? dt.coverArt.trim() : '',
      });
    }

    const songs = asArray(raw.song)
      .map((s) => {
        const discNumber = s.discNumber != null ? Number(s.discNumber) : 1;
        const discMeta = discMetaMap.get(discNumber);
        const songRawCoverArt = s.coverArt || '';
        const effectiveCoverArt =
          songRawCoverArt && songRawCoverArt !== albumCoverArt
            ? songRawCoverArt
            : (discMeta?.coverArt || songRawCoverArt || albumCoverArt);

        return {
          id: String(s.id),
          title: s.title || 'Untitled Track',
          album: s.album || raw.name || 'Untitled Album',
          albumId: String(s.albumId || raw.id),
          artist: s.artist || raw.artist || 'Unknown Artist',
          artistId: String(s.artistId || raw.artistId || ''),
          track: s.track != null ? Number(s.track) : null,
          discNumber,
          discSubtitle:
            (typeof s.discSubtitle === 'string' ? s.discSubtitle.trim() : '') ||
            discMeta?.title ||
            '',
          year: s.year ? Number(s.year) : (raw.year ? Number(raw.year) : null),
          genre: s.genre || raw.genre || '',
          coverArt: effectiveCoverArt,
          rawCoverArt: songRawCoverArt,
          size: Number(s.size || 0),
          duration: Number(s.duration || 0),
          bitRate: Number(s.bitRate || 0),
          suffix: (s.suffix || '').toLowerCase(),
          contentType: s.contentType || '',
          samplingRate: Number(s.samplingRate || 0),
          bitDepth: Number(s.bitDepth || 0),
          path: s.path || '',
          replayGain: parseReplayGain(s.replayGain),
        };
      })
      .sort((a, b) => {
        if (a.discNumber !== b.discNumber) return a.discNumber - b.discNumber;
        return (a.track ?? 9999) - (b.track ?? 9999);
      });

    const discs = [];
    const discByNumber = new Map();
    for (const song of songs) {
      const d = song.discNumber || 1;
      if (!discByNumber.has(d)) {
        const meta = discMetaMap.get(d);
        const info = {
          disc: d,
          title: meta?.title || song.discSubtitle || '',
          coverArt: meta?.coverArt || song.rawCoverArt || albumCoverArt,
          explicitDiscCover: Boolean(meta?.coverArt),
        };
        discByNumber.set(d, info);
        discs.push(info);
      } else {
        const info = discByNumber.get(d);
        if (!info.title && song.discSubtitle) {
          info.title = song.discSubtitle;
        }
        if (
          !info.explicitDiscCover &&
          (!info.coverArt || info.coverArt === albumCoverArt) &&
          song.rawCoverArt &&
          song.rawCoverArt !== albumCoverArt
        ) {
          info.coverArt = song.rawCoverArt;
        }
      }
    }

    const album = {
      id: String(raw.id),
      name: raw.name || raw.title || 'Untitled Album',
      artist: raw.artist || 'Unknown Artist',
      artistId: String(raw.artistId || ''),
      coverArt: albumCoverArt,
      songCount: Number(raw.songCount ?? songs.length),
      duration: Number(raw.duration || songs.reduce((acc, t) => acc + t.duration, 0)),
      year: raw.year ? Number(raw.year) : null,
      genre: raw.genre || '',
      discs,
      songs,
    };
    this.cache.albumById.set(key, album);
    return album;
  }
}
