const STORAGE_KEY = 'emp_scrobble_v1';

// Last.fm / OpenSubsonic conventions: a play counts once the track is half
// listened to, or after four minutes, whichever comes first.
const MAX_SCROBBLE_SECONDS = 240;
const MIN_TRACK_SECONDS = 30;
// Sample-to-sample jumps above this are seeks, not listening, and are ignored.
const MAX_LISTEN_DELTA_SECONDS = 5;

/**
 * Reports playback to Navidrome via the OpenSubsonic scrobble endpoint.
 *
 * Sends a "now playing" notification as soon as a track starts and a real
 * scrobble once the standard threshold is reached. Listens to AudioEngine
 * events so it stays decoupled from the UI. Seeks and paused stretches do not
 * inflate the listened-time counter.
 */
export class Scrobbler extends EventTarget {
  constructor(api, audio) {
    super();
    this.api = api;
    this.audio = audio;

    this.enabled = this.#loadEnabled();

    this._trackId = null;
    this._duration = 0;
    this._lastTime = 0;
    this._played = 0;
    this._nowPlayingSent = false;
    this._scrobbled = false;

    this.#bind();
  }

  #loadEnabled() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return true;
      return JSON.parse(raw)?.enabled !== false;
    } catch {
      return true;
    }
  }

  #saveEnabled() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ enabled: this.enabled }));
    } catch {
      // ignore storage failures
    }
  }

  #bind() {
    this.audio.addEventListener('trackchange', (e) => this.#onTrackChange(e.detail.track));
    this.audio.addEventListener('playstate', (e) => {
      if (e.detail.playing) this.#maybeNowPlaying();
    });
    this.audio.addEventListener('timeupdate', (e) => this.#onTimeUpdate(e.detail));
    this.audio.addEventListener('ended', () => this.#onEnded());
  }

  isEnabled() {
    return this.enabled;
  }

  setEnabled(enabled) {
    const next = Boolean(enabled);
    if (this.enabled === next) return;
    this.enabled = next;
    this.#saveEnabled();
    this.dispatchEvent(new CustomEvent('change', { detail: { enabled: next } }));
  }

  getState() {
    return { enabled: this.enabled };
  }

  #reset(track) {
    this._trackId = track?.id ? String(track.id) : null;
    this._duration = Number(track?.duration) || 0;
    this._lastTime = 0;
    this._played = 0;
    this._nowPlayingSent = false;
    this._scrobbled = false;
  }

  #onTrackChange(track) {
    this.#reset(track);
    // Gapless promotions fire trackchange after playback has already begun.
    if (track && this.audio.isPlaying) {
      this.#maybeNowPlaying();
    }
  }

  #maybeNowPlaying() {
    if (!this.enabled || !this._trackId || this._nowPlayingSent) return;
    this._nowPlayingSent = true;
    this.api.scrobble(this._trackId, { submission: false }).catch(() => {
      // Now-playing is best-effort; a failure should not block playback.
    });
  }

  #onTimeUpdate({ currentTime, duration }) {
    if (!this._trackId) return;
    if (Number.isFinite(duration) && duration > 0) {
      this._duration = duration;
    }

    const delta = currentTime - this._lastTime;
    this._lastTime = currentTime;

    if (this.enabled && delta > 0 && delta <= MAX_LISTEN_DELTA_SECONDS) {
      this._played += delta;
    }

    this.#maybeScrobble();
  }

  #threshold() {
    if (this._duration > 0) {
      return Math.min(this._duration / 2, MAX_SCROBBLE_SECONDS);
    }
    return MAX_SCROBBLE_SECONDS;
  }

  #eligible() {
    if (!this.enabled || !this._trackId || this._scrobbled) return false;
    if (this._duration > 0 && this._duration < MIN_TRACK_SECONDS) return false;
    return true;
  }

  #maybeScrobble() {
    if (!this.#eligible()) return;
    if (this._played < this.#threshold()) return;
    this.#submit();
  }

  #onEnded() {
    // Cover tracks finished cleanly when a playback error or the non-gapless
    // repeat-one path prevented the threshold tick from firing.
    if (this.#eligible()) {
      const reachedEnd = this._duration > 0 && this._lastTime >= this._duration - 1;
      if (reachedEnd || this._played >= this.#threshold()) {
        this.#submit();
      }
    }
    // Repeat-one can restart the same buffer without a trackchange event.
    this._lastTime = 0;
    this._played = 0;
    this._nowPlayingSent = false;
    this._scrobbled = false;
  }

  #submit() {
    if (!this.enabled || !this._trackId || this._scrobbled) return;
    this._scrobbled = true;
    this.api
      .scrobble(this._trackId, { submission: true, time: Date.now() })
      .catch(() => {
        // Leave the play unscrobbled on failure; nothing to retry offline.
      });
  }
}
