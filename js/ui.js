import { EQ_BANDS } from './dsp.js';
import { SpatialNav } from './spatial.js';
import { pickActiveLyricIndex } from './lyrics.js';

const THEME_STORAGE_KEY = 'emp_theme_v1';
const UI_MODE_STORAGE_KEY = 'emp_ui_mode_v1';
const UI_SCALE_STORAGE_KEY = 'emp_ui_scale_v1';
const LYRICS_OPEN_STORAGE_KEY = 'emp_lyrics_open_v1';
const LYRICS_LOWERCASE_STORAGE_KEY = 'emp_lyrics_lowercase_v1';

const DESKTOP_HINT = 'space: play · q: queue · s: shf · r: rpt · e: eq · y: lyrics · /: find';
const TV_HINT = '◀▶▲▼: move · ok: select · back: previous · ⏯: play';

// Remote / multimedia keys. Values are the legacy keyCodes TV browsers emit.
const MEDIA_KEYS = {
  179: 'playpause',
  415: 'playpause',
  10252: 'playpause',
  178: 'stop',
  413: 'stop',
  176: 'next',
  417: 'next',
  177: 'prev',
  412: 'prev',
};

const MEDIA_KEY_NAMES = {
  MediaPlayPause: 'playpause',
  MediaPlay: 'playpause',
  MediaPause: 'playpause',
  MediaStop: 'stop',
  MediaTrackNext: 'next',
  MediaFastForward: 'next',
  MediaTrackPrevious: 'prev',
  MediaRewind: 'prev',
};

function formatDuration(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  const n = Math.max(0, Math.floor(Number(bytes) || 0));
  if (n === 0) return '—';
  // Copyparty uses space-separated byte counts or compact sizes; show human MB for readability
  if (n >= 1024 * 1024) {
    return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  }
  if (n >= 1024) {
    return `${(n / 1024).toFixed(0)} KiB`;
  }
  return `${n} B`;
}

function formatTrackNumber(song, hasMultipleDiscs) {
  const tr = song.track != null ? String(song.track).padStart(2, '0') : '--';
  if (hasMultipleDiscs) {
    return `${song.discNumber || 1}-${tr}`;
  }
  return tr;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function hashBytesFnv1a(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

async function decodeImagePixels16(blob) {
  const size = 16;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  if (typeof createImageBitmap === 'function') {
    let bitmap = null;
    try {
      bitmap = await createImageBitmap(blob);
      ctx.drawImage(bitmap, 0, 0, size, size);
      return ctx.getImageData(0, 0, size, size).data;
    } catch {
      // Fall through to Image fallback
    } finally {
      if (bitmap && typeof bitmap.close === 'function') {
        bitmap.close();
      }
    }
  }

  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      try {
        ctx.drawImage(img, 0, 0, size, size);
        resolve(ctx.getImageData(0, 0, size, size).data);
      } catch {
        resolve(null);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

function areArtSignaturesEqual(a, b) {
  if (!a || !b) return false;
  if (a.byteLength === b.byteLength && a.byteHash === b.byteHash) {
    return true;
  }
  if (!a.pixels || !b.pixels || a.pixels.length !== b.pixels.length) {
    return false;
  }
  const pixelCount = a.pixels.length / 4;
  let totalDiff = 0;
  let maxPixelDiff = 0;
  for (let i = 0; i < a.pixels.length; i += 4) {
    const d =
      (Math.abs(a.pixels[i] - b.pixels[i]) +
        Math.abs(a.pixels[i + 1] - b.pixels[i + 1]) +
        Math.abs(a.pixels[i + 2] - b.pixels[i + 2])) /
      3;
    totalDiff += d;
    if (d > maxPixelDiff) maxPixelDiff = d;
  }
  const mad = totalDiff / pixelCount;
  return mad < 4.5 && maxPixelDiff < 32;
}

/**
 * Pure DOM controller for the Copyparty-style tree + file browser UI.
 * Communicates with NavidromeAPI and AudioEngine exclusively through their public
 * methods and EventTarget events.
 */
export class CopypartyUI {
  constructor(api, audio, scrobbler = null) {
    this.api = api;
    this.audio = audio;
    this.scrobbler = scrobbler;

    this.state = {
      level: 'root', // 'root' | 'artist' | 'album'
      artistId: null,
      albumId: null,
      artists: [],
      currentArtist: null,
      currentAlbum: null,
      expandedArtists: new Set(),
      loadingTreeArtists: new Set(),
      filter: '',
      activeDrawer: null, // null | 'srch' | 'cfg'
      treeOpen: window.innerWidth > 760,
      playerCollapsed: false,
      lyricsOpen: true,
      lyricsLowercase: true,
      sort: {
        root: { key: 'name', dir: 1 },
        artist: { key: 'year', dir: 1 },
        album: { key: 'track', dir: 1 },
      },
      displayedTracks: [],
      lastDurationForTicks: -1,
    };

    this._toastTimer = null;
    this._draggingSeek = false;
    this._draggingVol = false;
    this._eqControls = null;
    this._vuRaf = null;
    this._vuState = { l: 0, r: 0, holdL: 0, holdR: 0 };
    this._qDrag = null;
    this._suppressNextQClick = false;
    this._suppressNextTrackClick = false;
    this._artSigCache = new Map();
    this._albumDiscArtCache = new Map();
    this._discArtGen = 0;
    this._lyrics = null;
    this._lyricEls = [];
    this._activeLyricIndex = -1;
    this._lyricsGen = 0;
    this._lyricsResizeObserver = null;

    // 10-foot (tv) presentation state; resolves before first paint via the
    // inline boot script in index.html, then kept in sync here.
    this.uiMode = 'desktop';
    this.uiScale = 1;
    this._uiScalePref = 'auto';
    this._tvNav = null;
    this._drawerOpener = null;
    this._resizeTimer = null;

    this.dom = this.#queryDom();
    this.#buildEqRack();
    this.#buildTranscodeSelectors();
    this.#initLyricsPane();
    this.#initLyricsLowercase();
    this.#initTheme();
    this.#initVuCanvas();
    this.#initUiMode();
    this.#bindDomEvents();
    this.#bindEngineEvents();
  }

  #queryDom() {
    const $ = (id) => document.getElementById(id);
    return {
      loginView: $('login-view'),
      loginForm: $('login-form'),
      loginServer: $('login-server'),
      loginUser: $('login-user'),
      loginPass: $('login-pass'),
      loginError: $('login-error'),
      loginSubmit: $('login-submit'),
      loginStatus: $('login-status'),
      loginThemeBtn: $('login-theme-btn'),

      appView: $('app-view'),
      btnTopstripToggle: $('btn-topstrip-toggle'),
      topstripDetails: $('topstrip-details'),
      srvInfo: $('srv-info'),
      accUser: $('acc-user'),
      btnRefresh: $('btn-refresh'),
      btnLogout: $('btn-logout'),

      opaSrch: $('opa-srch'),
      opaQ: $('opa-q'),
      opaAuc: $('opa-auc'),
      opaCfg: $('opa-cfg'),
      opaLyr: $('opa-lyr'),
      ops: $('ops'),
      opsHint: $('ops-hint'),
      opDrawer: $('op-drawer'),
      panelSrch: $('panel-srch'),
      panelQ: $('panel-q'),
      panelAuc: $('panel-auc'),
      panelCfg: $('panel-cfg'),

      qSummary: $('q-summary'),
      qBtnShf: $('q-btn-shf'),
      qBtnRpt: $('q-btn-rpt'),
      qBtnClearUp: $('q-btn-clear-up'),
      qBtnClearAll: $('q-btn-clear-all'),
      qEmpty: $('q-empty'),
      qListWrap: $('q-list-wrap'),
      qBody: $('q-body'),

      dspDeckStatus: $('dsp-deck-status'),
      dspModeNote: $('dsp-mode-note'),
      dspBypassAll: $('dsp-bypass-all'),
      dspGapless: $('dsp-gapless'),
      dspCrossfade: $('dsp-crossfade'),
      dspCrossfadeVal: $('dsp-crossfade-val'),
      dspModeLinked: $('dsp-mode-linked'),
      dspModeIndep: $('dsp-mode-indep'),
      dspPitchReset: $('dsp-pitch-reset'),
      dspSpeed: $('dsp-speed'),
      dspSpeedVal: $('dsp-speed-val'),
      dspPitch: $('dsp-pitch'),
      dspPitchVal: $('dsp-pitch-val'),
      dspWasmStatus: $('dsp-wasm-status'),
      dspRevOn: $('dsp-rev-on'),
      dspRevPreset: $('dsp-rev-preset'),
      dspRevWet: $('dsp-rev-wet'),
      dspRevWetVal: $('dsp-rev-wet-val'),
      dspRevDecay: $('dsp-rev-decay'),
      dspRevDecayVal: $('dsp-rev-decay-val'),
      dspLimiter: $('dsp-limiter'),
      dspGr: $('dsp-gr'),
      dspEqOn: $('dsp-eq-on'),
      dspEqPreset: $('dsp-eq-preset'),
      dspEqReset: $('dsp-eq-reset'),
      dspEqSliders: $('dsp-eq-sliders'),
      dspRgMode: $('dsp-rg-mode'),
      dspRgClip: $('dsp-rg-clip'),
      dspRgPreamp: $('dsp-rg-preamp'),
      dspRgPreampVal: $('dsp-rg-preamp-val'),
      dspRgFallback: $('dsp-rg-fallback'),
      dspRgFallbackVal: $('dsp-rg-fallback-val'),
      dspRgInfo: $('dsp-rg-info'),

      tcActiveStatus: $('tc-active-status'),
      tcFormat: $('tc-format'),
      tcBitrateLabel: $('tc-bitrate-label'),
      tcBitrate: $('tc-bitrate'),
      tcAutoFallback: $('tc-auto-fallback'),
      tcFallbackLabel: $('tc-fallback-label'),
      tcFallbackFormat: $('tc-fallback-format'),
      tcStatusNote: $('tc-status-note'),

      filterInput: $('filter-input'),
      filterClear: $('filter-clear'),
      filterCount: $('filter-count'),

      themeSelect: $('theme-select'),
      uiModeSelect: $('ui-mode-select'),
      uiScaleSelect: $('ui-scale-select'),
      cfgServer: $('cfg-server'),
      cfgEngine: $('cfg-engine'),
      cfgScrobble: $('cfg-scrobble'),
      cfgLyricsLowercase: $('cfg-lyrics-lowercase'),
      cfgClearCache: $('cfg-clear-cache'),
      cfgSwitchServer: $('cfg-switch-server'),

      btnTreeToggle: $('btn-tree-toggle'),
      breadcrumbs: $('breadcrumbs'),
      pathMeta: $('path-meta'),

      tree: $('tree'),
      treeRootBtn: $('tree-root-btn'),
      treeLocateBtn: $('tree-locate-btn'),
      treeCollapseBtn: $('tree-collapse-btn'),
      treeCount: $('tree-count'),
      treeList: $('tree-list'),

      albumHeader: $('album-header'),
      albumCover: $('album-cover'),
      albumTitle: $('album-title'),
      albumSub: $('album-sub'),
      btnPlayAlbum: $('btn-play-album'),
      btnQueueAlbum: $('btn-queue-album'),
      btnQueueAlbumNext: $('btn-queue-album-next'),
      btnUpArtist: $('btn-up-artist'),

      browserStatus: $('browser-status'),
      filesWrap: $('files-wrap'),
      filesHead: $('files-head'),
      filesBody: $('files-body'),
      footerSummary: $('footer-summary'),
      footerUp: $('footer-up'),
      footerRoot: $('footer-root'),

      lyricsPane: $('lyrics-pane'),
      lyricsScroll: $('lyrics-scroll'),
      lyricsLines: $('lyrics-lines'),
      lyricsEmpty: $('lyrics-empty'),
      lyricsState: $('lyrics-state'),
      btnLyricsHide: $('btn-lyrics-hide'),

      toast: $('toast'),

      btnPlayerCollapse: $('btn-player-collapse'),
      btnPlayerExpand: $('btn-player-expand'),
      vuCanvas: $('vu-canvas'),
      widget: $('widget'),
      btnPrev: $('btn-prev'),
      btnPlay: $('btn-play'),
      btnNext: $('btn-next'),
      btnShuffle: $('btn-shuffle'),
      btnRepeat: $('btn-repeat'),
      npInf: $('np-inf'),
      npCover: $('np-cover'),
      npTitle: $('np-title'),
      npSub: $('np-sub'),
      pvol: $('pvol'),
      pvolFill: $('pvol-fill'),
      pvolLabel: $('pvol-label'),
      pbar: $('pbar'),
      pbarBuf: $('pbar-buf'),
      pbarPos: $('pbar-pos'),
      pbarTicks: $('pbar-ticks'),
      pbarCur: $('pbar-cur'),
      pbarDur: $('pbar-dur'),

      lightbox: $('lightbox'),
      lightboxImg: $('lightbox-img'),
    };
  }

  #initTheme() {
    let theme = 'dark';
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === 'light' || saved === 'dark') theme = saved;
    } catch {
      // ignore
    }
    this.setTheme(theme);
  }

  setTheme(theme) {
    const clean = theme === 'light' ? 'light' : 'dark';
    document.documentElement.classList.remove('dark', 'light');
    document.documentElement.classList.add(clean);
    this.dom.themeSelect.value = clean;
    this.dom.loginThemeBtn.textContent =
      clean === 'dark' ? 'theme: hotwire dark' : 'theme: hotwire light';
    try {
      localStorage.setItem(THEME_STORAGE_KEY, clean);
    } catch {
      // ignore
    }
    this.#drawVuFrame(this._vuState.l, this._vuState.r, this._vuState.holdL, this._vuState.holdR, false, false);
  }

  #applyDesktopLoginUI() {
    if (!this.api.isDesktop()) return;
    const input = this.dom.loginServer;
    if (!input) return;
    input.required = true;
    input.placeholder = 'http://192.168.1.50:4533 or https://music.example.com';
    const field = input.closest('.field');
    const label = field?.querySelector('label[for="login-server"]');
    if (label) {
      label.textContent = 'server url';
    }
    const hint = field?.querySelector('.field-hint');
    if (hint) {
      hint.innerHTML =
        'desktop mode proxies <code>/rest/*</code> locally — connect directly to any LAN or remote navidrome server with no CORS issues.';
    }
  }

  // =========================================================================
  // PRESENTATION MODE: DESKTOP vs 10-FOOT (TV)
  // =========================================================================

  #normalizeScalePref(value) {
    const allowed = ['auto', '1.25', '1.5', '1.6', '1.75', '2'];
    const raw = String(value ?? 'auto');
    return allowed.includes(raw) ? raw : 'auto';
  }

  #initUiMode() {
    const root = document.documentElement;
    this.uiMode = root.classList.contains('tv') ? 'tv' : 'desktop';
    let pref = 'auto';
    try {
      pref = localStorage.getItem(UI_SCALE_STORAGE_KEY) || 'auto';
    } catch {
      // ignore storage failures (private mode / tv browsers)
    }
    this._uiScalePref = this.#normalizeScalePref(pref);
    if (this.dom.uiModeSelect) this.dom.uiModeSelect.value = this.uiMode;
    if (this.dom.uiScaleSelect) this.dom.uiScaleSelect.value = this._uiScalePref;
    this.#applyUiMode(this.uiMode, { persist: false, focus: false, render: false });
  }

  #applyUiMode(mode, { persist = true, focus = true, render = true } = {}) {
    const next = mode === 'tv' ? 'tv' : 'desktop';
    const changed = next !== this.uiMode;
    this.uiMode = next;
    document.documentElement.classList.toggle('tv', next === 'tv');
    if (persist) {
      try {
        localStorage.setItem(UI_MODE_STORAGE_KEY, next);
      } catch {
        // ignore
      }
    }
    if (this.dom.uiModeSelect) this.dom.uiModeSelect.value = next;

    // Cover art opens the lightbox with a pointer; give the remote the same.
    for (const node of [this.dom.albumCover, this.dom.npCover]) {
      if (node) node.tabIndex = next === 'tv' ? 0 : -1;
    }

    this.#applyUiScale();

    if (next === 'tv') {
      if (!this._tvNav) this._tvNav = this.#createSpatialNav();
      if (this.dom.opsHint) this.dom.opsHint.textContent = TV_HINT;
    } else {
      this._tvNav = null;
      if (this.dom.opsHint) this.dom.opsHint.textContent = DESKTOP_HINT;
      const active = document.activeElement;
      if (active && active !== document.body && typeof active.blur === 'function') active.blur();
    }

    if (render && this.state.artists.length > 0) {
      this.#renderTree();
      this.#renderCurrentTable();
    }
    this.#initVuCanvas();
    if (focus && next === 'tv') this.#tvFocusTable();
    if (changed && persist) {
      this.#showToast(next === 'tv' ? 'ui: 10-foot mode on' : 'ui: desktop mode on', 'info');
    }
  }

  #applyUiScale() {
    let scale = 1;
    if (this.uiMode === 'tv') {
      const pref = parseFloat(this._uiScalePref);
      // 1.6x at 1080p, then proportional to the reported viewport so 4K panels
      // do not end up showing 1080p-sized text in the corner.
      scale = Number.isFinite(pref) && pref > 0 ? pref : (1.6 * window.innerWidth) / 1920;
      scale = Math.min(2.4, Math.max(1, scale));
      // Some TVs report a tiny CSS viewport with a 2x device pixel ratio.
      if (window.innerWidth / scale < 1000) {
        scale = Math.min(2.4, window.innerWidth / 1000);
      }
    }
    this.uiScale = Math.round(scale * 1000) / 1000;
    document.documentElement.style.setProperty('--ui-scale', String(this.uiScale));
    return this.uiScale;
  }

  #createSpatialNav() {
    return new SpatialNav({
      root: document.body,
      onActivate: (node) => this.#tvActivate(node),
      onBack: () => this.#tvBack(),
    });
  }

  #tvActivate(node) {
    if (!node) return false;
    const tag = node.tagName;

    // Native selects have no usable remote affordance: OK cycles the value.
    if (tag === 'SELECT') {
      const count = node.options.length;
      if (count > 0) {
        node.selectedIndex = (node.selectedIndex + 1) % count;
        node.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return true;
    }

    if (tag === 'INPUT') {
      // Checkboxes toggle; text fields hand over to the TV on-screen keyboard.
      if (node.type === 'checkbox' || node.type === 'radio') {
        node.click();
        return true;
      }
      return false;
    }

    // Rulers (volume / seek) act on arrow keys; OK gets a media affordance.
    if (node.getAttribute && node.getAttribute('role') === 'slider') {
      if (node === this.dom.pvol) {
        this.audio.toggleMute();
        return true;
      }
      if (node === this.dom.pbar) {
        this.audio.togglePlay();
        return true;
      }
      return false;
    }

    if (typeof node.click === 'function') {
      node.click();
      return true;
    }
    return false;
  }

  #tvBack() {
    if (!this.dom.lightbox.classList.contains('hidden')) {
      this.#closeLightbox();
      return true;
    }
    if (this.state.activeDrawer) {
      const opener = this._drawerOpener;
      this.#setDrawer(null);
      if (opener && opener.isConnected) opener.focus();
      return true;
    }
    if (this.state.level !== 'root') {
      this.#navigateUp();
      return true;
    }
    return false;
  }

  #tvMedia(action) {
    switch (action) {
      case 'playpause':
        this.audio.togglePlay();
        return true;
      case 'stop':
        this.audio.pause();
        return true;
      case 'next':
        this.audio.next();
        return true;
      case 'prev':
        this.audio.prev();
        return true;
      default:
        return false;
    }
  }

  #tvFocusTable() {
    if (this.uiMode !== 'tv' || !this._tvNav) return;
    if (this.state.activeDrawer) return;
    if (this.dom.loginView && !this.dom.loginView.classList.contains('hidden')) {
      this._tvNav.focus(this.dom.loginServer);
      return;
    }
    const btn = this.dom.filesBody && this.dom.filesBody.querySelector('.row-link');
    if (btn) {
      this._tvNav.focus(btn);
      return;
    }
    if (this.state.level === 'album') {
      this._tvNav.focus(this.dom.btnPlayAlbum);
      return;
    }
    this._tvNav.refresh();
    this._tvNav.focusFirst(this.dom.filesWrap);
  }

  /** Remember which row had focus so re-renders can restore it. */
  #tvSnapshotFocus(zone) {
    if (this.uiMode !== 'tv') return null;
    const active = document.activeElement;
    if (!active || active === document.body) return null;

    if (zone === 'files') {
      const row = active.closest('#files-body tr');
      if (!row) return null;
      return {
        zone,
        songId: row.dataset.songId || null,
        artistId: row.dataset.artistId || null,
        albumId: row.dataset.albumId || null,
        cell: active.classList.contains('row-q-btn') ? 'q' : 'link',
      };
    }

    if (zone === 'tree') {
      const row = active.closest('.tree-row, .tree-album-row');
      if (!row) return null;
      return {
        zone,
        artistId: row.dataset.artistId || null,
        albumId: row.dataset.albumId || null,
        exp: Boolean(active.closest('.tree-exp')),
      };
    }

    if (zone === 'queue') {
      const row = active.closest('#q-body tr');
      if (!row) return null;
      return { zone, qIdx: row.dataset.qIdx || null };
    }

    return null;
  }

  #tvRestoreFocus(snap) {
    if (!snap || this.uiMode !== 'tv' || !this._tvNav) return false;
    let target = null;

    if (snap.zone === 'files') {
      for (const tr of this.dom.filesBody.querySelectorAll('tr')) {
        const match = snap.songId
          ? tr.dataset.songId === snap.songId
          : snap.albumId
            ? tr.dataset.albumId === snap.albumId
            : snap.artistId
              ? tr.dataset.artistId === snap.artistId
              : false;
        if (!match) continue;
        target = snap.cell === 'q' ? tr.querySelector('.row-q-btn') : tr.querySelector('.row-link');
        if (target) break;
      }
    } else if (snap.zone === 'tree') {
      const selector = snap.albumId
        ? `.tree-album-row[data-album-id="${CSS.escape(snap.albumId)}"]`
        : snap.artistId
          ? `.tree-row[data-artist-id="${CSS.escape(snap.artistId)}"]`
          : null;
      if (selector) {
        const row = this.dom.treeList.querySelector(selector);
        if (row) target = snap.exp ? row.querySelector('.tree-exp') : row;
      }
    } else if (snap.zone === 'queue' && snap.qIdx != null) {
      target = this.dom.qBody.querySelector(`tr[data-q-idx="${CSS.escape(snap.qIdx)}"]`);
    }

    return target ? this._tvNav.focus(target) : false;
  }

  /** TV panels have room for the extra metadata columns only when the
   *  effective (pre-scale) width is wide enough. */
  #optionalCols() {
    if (this.uiMode !== 'tv') return true;
    return window.innerWidth / (this.uiScale || 1) >= 1500;
  }

  #closeLightbox() {
    if (this.dom.lightbox.classList.contains('hidden')) return;
    this.dom.lightbox.classList.add('hidden');
    if (this.uiMode === 'tv' && this._tvNav) {
      this._tvNav.setScope(null);
      this.#tvFocusTable();
    }
  }

  #onViewportChange() {
    const beforeScale = this.uiScale;
    const widthChanged = Math.abs((this._lastWidth || window.innerWidth) - window.innerWidth) > 2;
    this._lastWidth = window.innerWidth;
    if (this.uiMode === 'tv') this.#applyUiScale();
    if (
      this.uiMode === 'tv' &&
      (widthChanged || Math.abs(beforeScale - this.uiScale) > 0.001)
    ) {
      // Column count depends on the effective width, so re-render the list.
      this.#renderCurrentTable();
    }
    this.#initVuCanvas();
    if (this._tvNav) this._tvNav.refresh();
    this.#recenterActiveLyric();
  }

  async init() {
    this.#applyDesktopLoginUI();
    this.#updateVolumeUI(this.audio.volume, this.audio.muted);
    this.#syncDspUI();
    this.#syncTranscodeUI();
    this.#syncDeckUI();
    this.#syncQueueUI();
    this.#applyTreeVisibility();

    const saved = this.api.loadSavedSession();
    if (saved) {
      this.dom.loginServer.value = saved.baseUrl || '';
      this.dom.loginUser.value = saved.username || '';
      this.#showLoginView('Reconnecting to saved server...');
      this.dom.loginSubmit.disabled = true;

      const ok = await this.api.verifySavedSession();
      this.dom.loginSubmit.disabled = false;
      this.dom.loginStatus.textContent = '';

      if (ok) {
        await this.#enterApp();
        return;
      }

      this.#showLoginError(
        'Saved session could not connect. Verify your server URL or sign in again.'
      );
      this.dom.loginPass.focus();
      return;
    }

    this.#showLoginView();
    this.dom.loginServer.focus();
  }

  #showLoginView(statusText = '') {
    this.dom.appView.classList.add('hidden');
    this.dom.loginView.classList.remove('hidden');
    this.dom.loginStatus.textContent = statusText;
    if (!statusText) {
      this.dom.loginError.classList.add('hidden');
    }
    document.title = 'login // emp';
  }

  #showLoginError(msg) {
    this.dom.loginError.textContent = msg;
    this.dom.loginError.classList.remove('hidden');
  }

  async #enterApp() {
    this.dom.loginView.classList.add('hidden');
    this.dom.appView.classList.remove('hidden');
    this.#initVuCanvas();
    this.dom.accUser.textContent = this.api.session.username;
    this.dom.cfgServer.textContent = this.api.session.baseUrl || '(same-origin /rest/*)';
    this.#updateTopStrip();

    try {
      this.#setBrowserStatus('Loading artists from Navidrome...');
      this.state.artists = await this.api.getArtists();
      this.#updateTopStrip();
      this.#renderTree();
      const initialRoute = this.#isValidRoute(window.history?.state)
        ? window.history.state
        : this.#parseHash();
      try {
        window.history.replaceState(initialRoute, '');
      } catch {
        // ignore
      }
      await this.#handleRoute({ route: initialRoute });
    } catch (err) {
      this.#setBrowserStatus(err.message || 'Failed to load library.', true);
    }
  }

  #updateTopStrip() {
    const host = this.api.getDisplayHost();
    const count = this.state.artists.length;
    const srvVer = this.api.serverInfo?.serverVersion
      ? ` ${this.api.serverInfo.serverVersion}`
      : '';
    const modeLabel = 'webaudio-buf';
    const dspState = this.audio.getDspState();
    const tcState = this.audio.getTranscodeState();
    const fmtDesc = (spec) =>
      spec.supportsBitrate ? `${spec.shortLabel} ${tcState.bitrate}k` : spec.shortLabel;
    const streamLabel =
      tcState.format === 'raw'
        ? tcState.autoFallback
          ? `raw (auto->${fmtDesc(tcState.fallbackSpec)})`
          : 'raw'
        : fmtDesc(tcState.formatSpec);
    const dspSummary = dspState.summaryTags.length > 0
      ? ` // dsp: ${dspState.summaryTags.join(', ')}`
      : '';
    this.dom.srvInfo.textContent =
      `${host}${srvVer} // ${count} artists // stream: ${streamLabel} // ${modeLabel}${dspSummary}`;
    const engineFormatDesc =
      tcState.format === 'raw'
        ? tcState.autoFallback
          ? `format=raw, auto-fallback=${fmtDesc(tcState.fallbackSpec)}`
          : 'format=raw'
        : `format=${fmtDesc(tcState.formatSpec)}`;
    this.dom.cfgEngine.textContent = `${modeLabel} (${engineFormatDesc}, sample-accurate gapless)`;
    this.dom.opaAuc.classList.toggle('has-dsp', dspState.summaryTags.length > 0);
  }

  #syncScrobbleUI() {
    if (!this.scrobbler || !this.dom.cfgScrobble) return;
    const on = this.scrobbler.isEnabled();
    this.dom.cfgScrobble.textContent = `scrobble: ${on ? 'on' : 'off'}`;
    this.dom.cfgScrobble.classList.toggle('is-violet', on);
  }

  #bindDomEvents() {
    // Login form
    this.dom.loginThemeBtn.addEventListener('click', () => {
      const next = document.documentElement.classList.contains('dark') ? 'light' : 'dark';
      this.setTheme(next);
    });

    this.dom.loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      this.dom.loginError.classList.add('hidden');
      const server = this.dom.loginServer.value.trim();
      const user = this.dom.loginUser.value.trim();
      const pass = this.dom.loginPass.value;

      this.dom.loginSubmit.disabled = true;
      this.dom.loginStatus.textContent = 'Connecting...';

      try {
        await this.api.login(server, user, pass);
        this.dom.loginPass.value = '';
        this.dom.loginStatus.textContent = '';
        await this.#enterApp();
      } catch (err) {
        this.dom.loginStatus.textContent = '';
        this.#showLoginError(err.message || 'Login failed.');
      } finally {
        this.dom.loginSubmit.disabled = false;
      }
    });

    // Top bar actions
    this.dom.btnTopstripToggle.addEventListener('click', () => {
      const expanded = this.dom.topstripDetails.classList.toggle('hidden') === false;
      this.dom.btnTopstripToggle.classList.toggle('active', expanded);
      this.dom.btnTopstripToggle.setAttribute('aria-expanded', String(expanded));
    });
    this.dom.btnRefresh.addEventListener('click', () => this.#reloadLibrary());
    this.dom.btnLogout.addEventListener('click', () => this.#handleLogout());
    this.dom.cfgSwitchServer.addEventListener('click', () => this.#handleLogout());
    this.dom.cfgClearCache.addEventListener('click', () => this.#reloadLibrary());

    // Toolbar buttons (#ops)
    this.dom.opaSrch.addEventListener('click', () => {
      this.#setDrawer(this.state.activeDrawer === 'srch' ? null : 'srch');
      if (this.state.activeDrawer === 'srch') {
        this.dom.filterInput.focus();
        this.dom.filterInput.select();
      }
    });
    this.dom.opaQ.addEventListener('click', () => {
      this.#setDrawer(this.state.activeDrawer === 'q' ? null : 'q');
      if (this.state.activeDrawer === 'q') {
        this.#syncQueueUI();
      }
    });
    this.dom.opaAuc.addEventListener('click', () => {
      this.#setDrawer(this.state.activeDrawer === 'auc' ? null : 'auc');
      if (this.state.activeDrawer === 'auc') {
        this.#syncDspUI();
        this.#syncTranscodeUI();
        this.#syncDeckUI();
      }
    });
    this.dom.opaCfg.addEventListener('click', () => {
      this.#setDrawer(this.state.activeDrawer === 'cfg' ? null : 'cfg');
    });
    this.dom.opaLyr.addEventListener('click', () => this.#toggleLyricsPane());
    this.dom.btnLyricsHide.addEventListener('click', (e) => {
      this.#hideLyricsPane({ focusToggle: e.detail === 0 });
    });

    // Queue drawer actions ([ q ])
    this.dom.qBtnShf.addEventListener('click', () => this.audio.toggleShuffle());
    this.dom.qBtnRpt.addEventListener('click', () => this.audio.cycleRepeatMode());
    this.dom.qBtnClearUp.addEventListener('click', () => this.audio.clearQueue({ keepCurrent: true }));
    this.dom.qBtnClearAll.addEventListener('click', () => this.audio.clearQueue({ keepCurrent: false }));
    this.#bindQueueDragEvents();

    // Audio / DSP drawer controls (🎺)
    this.dom.dspBypassAll.addEventListener('click', () => {
      const cur = this.audio.getDspState().dsp.bypassAll;
      this.audio.setBypassAllDsp(!cur);
    });
    this.dom.dspGapless.addEventListener('change', (e) => {
      this.audio.setGaplessEnabled(e.target.checked);
    });
    this.dom.dspCrossfade.addEventListener('input', (e) => {
      this.audio.setCrossfade(parseFloat(e.target.value));
    });
    this.dom.dspModeLinked.addEventListener('click', () => {
      this.audio.setPitchMode('linked');
    });
    this.dom.dspModeIndep.addEventListener('click', () => {
      this.audio.setPitchMode('independent');
    });
    this.dom.dspPitchReset.addEventListener('click', () => {
      this.audio.resetSpeedPitch();
    });
    this.dom.dspSpeed.addEventListener('input', (e) => {
      this.audio.setSpeed(parseFloat(e.target.value));
    });
    this.dom.dspSpeed.addEventListener('dblclick', () => {
      this.audio.setSpeed(1.0);
    });
    for (const btn of document.querySelectorAll('.dsp-speed-preset')) {
      btn.addEventListener('click', () => {
        this.audio.setSpeed(parseFloat(btn.dataset.speed));
      });
    }
    this.dom.dspPitch.addEventListener('input', (e) => {
      this.audio.setPitchSemitones(parseFloat(e.target.value));
    });
    this.dom.dspPitch.addEventListener('dblclick', () => {
      this.audio.setPitchSemitones(0);
    });
    this.dom.dspRevOn.addEventListener('change', (e) => {
      this.audio.setReverbEnabled(e.target.checked);
    });
    this.dom.dspRevPreset.addEventListener('change', (e) => {
      this.audio.setReverbPreset(e.target.value);
    });
    this.dom.dspRevWet.addEventListener('input', (e) => {
      this.audio.setReverbWet(parseFloat(e.target.value) / 100);
    });
    this.dom.dspRevDecay.addEventListener('input', (e) => {
      this.audio.setReverbDecay(parseFloat(e.target.value));
    });
    this.dom.dspLimiter.addEventListener('change', (e) => {
      this.audio.setLimiterMode(e.target.value);
    });
    this.dom.dspEqOn.addEventListener('change', (e) => {
      this.audio.setEqEnabled(e.target.checked);
    });
    this.dom.dspEqPreset.addEventListener('change', (e) => {
      if (e.target.value !== 'custom') {
        this.audio.applyEqPreset(e.target.value);
      }
    });
    this.dom.dspEqReset.addEventListener('click', () => {
      this.audio.resetEq();
    });
    this.dom.dspRgMode.addEventListener('change', (e) => {
      this.audio.setReplayGainMode(e.target.value);
    });
    this.dom.dspRgClip.addEventListener('change', (e) => {
      this.audio.setReplayGainPreventClipping(e.target.checked);
    });
    this.dom.dspRgPreamp.addEventListener('input', (e) => {
      this.audio.setReplayGainPreamp(parseFloat(e.target.value));
    });
    this.dom.dspRgPreamp.addEventListener('dblclick', () => {
      this.audio.setReplayGainPreamp(0);
    });
    this.dom.dspRgFallback.addEventListener('input', (e) => {
      this.audio.setReplayGainFallback(parseFloat(e.target.value));
    });
    this.dom.dspRgFallback.addEventListener('dblclick', () => {
      this.audio.setReplayGainFallback(-6);
    });

    // Stream & Transcoding controls (separate from DSP)
    this.dom.tcFormat.addEventListener('change', (e) => {
      this.audio.setTranscodeFormat(e.target.value);
    });
    this.dom.tcBitrate.addEventListener('change', (e) => {
      this.audio.setTranscodeBitrate(Number(e.target.value));
    });
    this.dom.tcAutoFallback.addEventListener('change', (e) => {
      this.audio.setAutoFallback(e.target.checked);
    });
    this.dom.tcFallbackFormat.addEventListener('change', (e) => {
      this.audio.setFallbackFormat(e.target.value);
    });

    // Filter input
    this.dom.filterInput.addEventListener('input', () => {
      this.state.filter = this.dom.filterInput.value.trim().toLowerCase();
      this.#renderTree();
      this.#renderCurrentTable();
    });

    this.dom.filterClear.addEventListener('click', () => {
      this.state.filter = '';
      this.dom.filterInput.value = '';
      this.#renderTree();
      this.#renderCurrentTable();
      this.dom.filterInput.focus();
    });

    // Theme select
    this.dom.themeSelect.addEventListener('change', (e) => {
      this.setTheme(e.target.value);
    });

    // Presentation mode: desktop layout vs 10-foot smart tv layout.
    this.dom.uiModeSelect.addEventListener('change', (e) => {
      this.#applyUiMode(e.target.value, { persist: true, focus: true, render: true });
    });

    this.dom.uiScaleSelect.addEventListener('change', (e) => {
      this._uiScalePref = this.#normalizeScalePref(e.target.value);
      try {
        localStorage.setItem(UI_SCALE_STORAGE_KEY, this._uiScalePref);
      } catch {
        // ignore
      }
      this.#applyUiScale();
      this.#renderCurrentTable();
      this.#initVuCanvas();
      if (this._tvNav) this._tvNav.refresh();
    });

    // Scrobble toggle
    if (this.scrobbler) {
      this.dom.cfgScrobble.addEventListener('click', () => {
        this.scrobbler.setEnabled(!this.scrobbler.isEnabled());
        this.#syncScrobbleUI();
      });
      this.#syncScrobbleUI();
    }

    this.dom.cfgLyricsLowercase.addEventListener('click', () => {
      this.#toggleLyricsLowercase();
    });

    // Tree controls
    this.dom.btnTreeToggle.addEventListener('click', () => {
      this.state.treeOpen = !this.state.treeOpen;
      this.#applyTreeVisibility();
    });
    this.dom.treeRootBtn.addEventListener('click', () => this.navigateToRoot());
    this.dom.treeLocateBtn.addEventListener('click', () => this.#locateInTree());
    this.dom.treeCollapseBtn.addEventListener('click', () => {
      this.state.expandedArtists.clear();
      this.#renderTree();
    });

    // Album header actions
    this.dom.btnPlayAlbum.addEventListener('click', () => {
      if (this.state.displayedTracks.length > 0) {
        this.audio.playTrack(this.state.displayedTracks[0], this.state.displayedTracks, 0);
      }
    });
    this.dom.btnQueueAlbum.addEventListener('click', () => {
      if (this.state.displayedTracks.length > 0) {
        this.audio.enqueue(this.state.displayedTracks, { playNext: false });
        this.#showToast(`queued ${this.state.displayedTracks.length} tracks`, 'info');
      }
    });
    this.dom.btnQueueAlbumNext.addEventListener('click', () => {
      if (this.state.displayedTracks.length > 0) {
        this.audio.enqueue(this.state.displayedTracks, { playNext: true });
        this.#showToast(`queued ${this.state.displayedTracks.length} tracks next`, 'info');
      }
    });
    this.dom.btnUpArtist.addEventListener('click', () => this.#navigateUp());
    this.dom.albumCover.addEventListener('click', () => {
      if (this.dom.albumCover.src) this.#openLightbox(this.dom.albumCover.src);
    });

    // Footer links
    this.dom.footerUp.addEventListener('click', () => this.#navigateUp());
    this.dom.footerRoot.addEventListener('click', () => this.navigateToRoot());

    // Player collapse / expand
    this.dom.btnPlayerCollapse.addEventListener('click', () => this.#togglePlayerBar());
    this.dom.btnPlayerExpand.addEventListener('click', () => this.#togglePlayerBar());

    // Transport buttons
    this.dom.btnPrev.addEventListener('click', () => this.audio.prev());
    this.dom.btnPlay.addEventListener('click', () => this.audio.togglePlay());
    this.dom.btnNext.addEventListener('click', () => this.audio.next());
    this.dom.btnShuffle.addEventListener('click', () => this.audio.toggleShuffle());
    this.dom.btnRepeat.addEventListener('click', () => this.audio.cycleRepeatMode());

    // Clicking now playing title jumps to the track's album
    this.dom.npTitle.addEventListener('click', () => {
      const tr = this.audio.currentTrack;
      if (tr && tr.artistId && tr.albumId) {
        this.navigateToAlbum(tr.artistId, tr.albumId);
      }
    });
    this.dom.npTitle.style.cursor = 'pointer';

    this.dom.npCover.addEventListener('click', () => {
      if (this.dom.npCover.src) this.#openLightbox(this.dom.npCover.src);
    });

    // Lightbox close
    this.dom.lightbox.addEventListener('click', () => this.#closeLightbox());

    // Pill volume slider (pointer + keyboard + double-click mute)
    const setVolFromClientX = (clientX) => {
      const rect = this.dom.pvol.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      this.audio.setVolume(ratio);
    };

    this.dom.pvol.addEventListener('pointerdown', (e) => {
      this._draggingVol = true;
      this.dom.pvol.setPointerCapture(e.pointerId);
      setVolFromClientX(e.clientX);
    });
    this.dom.pvol.addEventListener('pointermove', (e) => {
      if (this._draggingVol) setVolFromClientX(e.clientX);
    });
    this.dom.pvol.addEventListener('pointerup', (e) => {
      if (this._draggingVol) {
        this._draggingVol = false;
        this.dom.pvol.releasePointerCapture(e.pointerId);
      }
    });
    this.dom.pvol.addEventListener('dblclick', () => this.audio.toggleMute());
    this.dom.pvol.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const rawDelta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : -e.deltaX;
        if (rawDelta === 0) return;
        const step = e.shiftKey ? 0.02 : 0.05;
        const delta = rawDelta < 0 ? step : -step;
        this.audio.setVolume(this.audio.volume + delta);
      },
      { passive: false }
    );
    this.dom.pvol.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
        e.preventDefault();
        this.audio.setVolume(this.audio.volume + 0.05);
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
        e.preventDefault();
        this.audio.setVolume(this.audio.volume - 0.05);
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        this.audio.toggleMute();
      }
    });

    // Pill seek bar (pointer + keyboard)
    const seekFromClientX = (clientX) => {
      const rect = this.dom.pbar.getBoundingClientRect();
      if (rect.width <= 0) return;
      const dur = this.audio.getState().duration;
      if (!dur || dur <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      this.audio.seek(ratio * dur);
    };

    this.dom.pbar.addEventListener('pointerdown', (e) => {
      if (!this.audio.currentTrack) return;
      this._draggingSeek = true;
      this.dom.pbar.setPointerCapture(e.pointerId);
      seekFromClientX(e.clientX);
    });
    this.dom.pbar.addEventListener('pointermove', (e) => {
      if (this._draggingSeek) seekFromClientX(e.clientX);
    });
    this.dom.pbar.addEventListener('pointerup', (e) => {
      if (this._draggingSeek) {
        this._draggingSeek = false;
        this.dom.pbar.releasePointerCapture(e.pointerId);
      }
    });
    this.dom.pbar.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        this.audio.seekBy(5);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        this.audio.seekBy(-5);
      }
    });

    // History & hash routing (never mutates window.location.hash directly so iOS standalone PWA never reloads)
    window.addEventListener('popstate', (e) => {
      if (!this.api.isAuthenticated()) return;
      const route = this.#isValidRoute(e.state) ? e.state : this.#parseHash();
      this.#handleRoute({ route });
    });
    window.addEventListener('hashchange', () => {
      if (!this.api.isAuthenticated() || this.#isStandalonePwa()) return;
      const route = this.#parseHash();
      if (this.#routeKey(route) !== this.#routeKey(this.#currentRoute())) {
        this.#handleRoute({ route });
      }
    });

    // Keyboard shortcuts
    window.addEventListener('keydown', (e) => this.#handleKeydown(e));

    // Panel / window-size changes rescale the TV UI and resize the vu bitmap.
    window.addEventListener('resize', () => {
      clearTimeout(this._resizeTimer);
      this._resizeTimer = setTimeout(() => this.#onViewportChange(), 150);
    });
  }

  #bindEngineEvents() {
    this.audio.addEventListener('trackchange', (e) => {
      this.#updateNowPlaying(e.detail.track);
      this.#highlightPlayingRow();
      this.#loadLyricsForTrack(e.detail.track);
    });

    this.audio.addEventListener('playstate', (e) => {
      const { playing, loading } = e.detail;
      if (loading && !playing) {
        this.dom.btnPlay.textContent = '…';
      } else {
        this.dom.btnPlay.textContent = playing ? '⏸' : '▶';
      }
      this.dom.btnPlay.classList.toggle('is-playing', Boolean(playing));
      if (playing) {
        this.#startVuMeter();
      }
      this.#highlightPlayingRow();
      if (this.state.activeDrawer === 'q') {
        this.#syncQueueUI();
      }
    });

    this.audio.addEventListener('timeupdate', (e) => {
      const { currentTime, duration, bufferedEnd } = e.detail;
      this.#updateSeekUI(currentTime, duration, bufferedEnd);
      this.#syncLyricsToTime(currentTime);
      if (this.state.activeDrawer === 'auc') {
        const gr = this.audio.getLimiterReductionDb();
        this.dom.dspGr.textContent = `gr: ${gr.toFixed(1)} db`;
      }
    });

    this.audio.addEventListener('volumechange', (e) => {
      this.#updateVolumeUI(e.detail.volume, e.detail.muted);
    });

    this.audio.addEventListener('modechange', () => {
      this.#updateTopStrip();
      this.#syncDspUI();
    });

    this.audio.addEventListener('dspchange', () => {
      this.#syncDspUI();
      this.#updateTopStrip();
    });

    this.audio.addEventListener('transcodechange', () => {
      this.#syncTranscodeUI();
      this.#updateTopStrip();
      this.#updateNowPlayingMeta(this.audio.currentTrack);
    });

    this.audio.addEventListener('deckchange', () => {
      this.#syncDeckUI();
      if (this.state.activeDrawer === 'q') {
        this.#syncQueueUI();
      }
    });

    this.audio.addEventListener('queuechange', () => {
      this.#syncQueueUI();
    });

    this.audio.addEventListener('error', (e) => {
      this.#showToast(e.detail.message || 'Audio playback error.');
    });
  }

  #handleKeydown(e) {
    // Remote / multimedia transport keys work in both modes.
    const media = MEDIA_KEYS[e.keyCode] || MEDIA_KEY_NAMES[e.key];
    if (media) {
      e.preventDefault();
      this.#tvMedia(media);
      return;
    }

    // 10-foot mode: the D-pad drives focus, not playback seeking.
    if (this.uiMode === 'tv' && this._tvNav) {
      // First arrow press after a re-render / remote idle re-enters the list.
      if (
        document.activeElement === document.body &&
        !this.state.activeDrawer &&
        typeof e.key === 'string' &&
        e.key.startsWith('Arrow')
      ) {
        e.preventDefault();
        this.#tvFocusTable();
        return;
      }
      if (this._tvNav.handleKey(e)) {
        e.preventDefault();
        return;
      }
      if (typeof e.key === 'string' && e.key.startsWith('Arrow')) return;
    }

    if (!this.api.isAuthenticated()) return;

    if (e.key === 'Escape') {
      if (this._qDrag) {
        this.#cancelQueueDrag();
        return;
      }
      if (!this.dom.lightbox.classList.contains('hidden')) {
        this.#closeLightbox();
        return;
      }
      if (this.state.activeDrawer) {
        this.#setDrawer(null);
        return;
      }
    }

    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    switch (e.key) {
      case ' ':
      case 'p':
      case 'P':
        if (this.audio.currentTrack) {
          e.preventDefault();
          this.audio.togglePlay();
        }
        break;
      case 'j':
      case 'J':
        e.preventDefault();
        this.audio.prev();
        break;
      case 'l':
      case 'L':
        e.preventDefault();
        this.audio.next();
        break;
      case 'ArrowLeft':
        if (this.audio.currentTrack) {
          e.preventDefault();
          this.audio.seekBy(-5);
        }
        break;
      case 'ArrowRight':
        if (this.audio.currentTrack) {
          e.preventDefault();
          this.audio.seekBy(5);
        }
        break;
      case '/':
        e.preventDefault();
        this.#setDrawer('srch');
        this.dom.filterInput.focus();
        this.dom.filterInput.select();
        break;
      case 'Backspace':
        e.preventDefault();
        this.#navigateUp();
        break;
      case 'q':
      case 'Q':
        e.preventDefault();
        this.#setDrawer(this.state.activeDrawer === 'q' ? null : 'q');
        if (this.state.activeDrawer === 'q') {
          this.#syncQueueUI();
        }
        break;
      case 's':
      case 'S':
        e.preventDefault();
        this.audio.toggleShuffle();
        break;
      case 'r':
      case 'R':
        e.preventDefault();
        this.audio.cycleRepeatMode();
        break;
      case 'e':
      case 'E':
        e.preventDefault();
        this.#setDrawer(this.state.activeDrawer === 'auc' ? null : 'auc');
        if (this.state.activeDrawer === 'auc') {
          this.#syncDspUI();
          this.#syncTranscodeUI();
          this.#syncDeckUI();
        }
        break;
      case 't':
      case 'T':
        e.preventDefault();
        this.state.treeOpen = !this.state.treeOpen;
        this.#applyTreeVisibility();
        break;
      case 'm':
      case 'M':
        e.preventDefault();
        this.#togglePlayerBar();
        break;
      case 'y':
      case 'Y':
        e.preventDefault();
        this.#toggleLyricsPane();
        break;
      default:
        break;
    }
  }

  #handleLogout() {
    const prevBase = this.api.session?.baseUrl || '';
    const prevUser = this.api.session?.username || '';
    this.audio.stop();
    this.api.logout();
    this._artSigCache.clear();
    this._albumDiscArtCache.clear();
    this._discArtGen++;
    this.state.artists = [];
    this.state.currentArtist = null;
    this.state.currentAlbum = null;
    this.state.expandedArtists.clear();
    this.state.filter = '';
    this.dom.filterInput.value = '';
    this.#setDrawer(null);
    this.state.level = 'root';
    this.state.artistId = null;
    this.state.albumId = null;
    const rootRoute = { level: 'root', artistId: null, albumId: null };
    try {
      if (this.#isStandalonePwa()) {
        window.history.replaceState(rootRoute, '');
      } else {
        window.history.replaceState(rootRoute, '', '#/');
      }
    } catch {
      // ignore
    }
    this.dom.loginServer.value = prevBase;
    this.dom.loginUser.value = prevUser;
    this.dom.loginPass.value = '';
    this.#showLoginView();
    this.dom.loginPass.focus();
  }

  async #reloadLibrary() {
    this.api.clearCache();
    this._artSigCache.clear();
    this._albumDiscArtCache.clear();
    this._discArtGen++;
    this.#setBrowserStatus('Refreshing library from Navidrome...');
    try {
      this.state.artists = await this.api.getArtists({ forceRefresh: true });
      this.#updateTopStrip();
      this.#renderTree();
      await this.#handleRoute({ forceRefresh: true });
    } catch (err) {
      this.#setBrowserStatus(err.message || 'Refresh failed.', true);
    }
  }

  #setDrawer(name) {
    const nav = this.uiMode === 'tv' ? this._tvNav : null;
    if (nav && name) {
      this._drawerOpener = document.activeElement;
    }

    this.state.activeDrawer = name;
    this.dom.opaSrch.classList.toggle('active', name === 'srch');
    this.dom.opaQ.classList.toggle('active', name === 'q');
    this.dom.opaAuc.classList.toggle('active', name === 'auc');
    this.dom.opaCfg.classList.toggle('active', name === 'cfg');

    if (!name) {
      this.dom.opDrawer.classList.add('hidden');
      this.dom.panelSrch.classList.add('hidden');
      this.dom.panelQ.classList.add('hidden');
      this.dom.panelAuc.classList.add('hidden');
      this.dom.panelCfg.classList.add('hidden');
      if (nav) {
        nav.setScope(null);
        nav.refresh();
      }
      return;
    }

    this.dom.opDrawer.classList.remove('hidden');
    this.dom.panelSrch.classList.toggle('hidden', name !== 'srch');
    this.dom.panelQ.classList.toggle('hidden', name !== 'q');
    this.dom.panelAuc.classList.toggle('hidden', name !== 'auc');
    this.dom.panelCfg.classList.toggle('hidden', name !== 'cfg');

    if (nav) {
      // Keep the toolbar reachable so Up/back can return to the tabs.
      nav.setScope([this.dom.ops, this.dom.opDrawer]);
      nav.refresh();
      const panel = this.dom.opDrawer.querySelector('.drawer-panel:not(.hidden)');
      const first =
        panel &&
        panel.querySelector(
          'input:not([type="hidden"]), select, button:not(:disabled), [role="slider"]'
        );
      if (first && first.isConnected) nav.focus(first);
      // Rows rendered by the panel's change handlers join the scope next frame.
      requestAnimationFrame(() => {
        if (this.state.activeDrawer === name) nav.refresh();
      });
    }
  }

  // =========================================================================
  // QUEUE, SHUFFLE & REPEAT UI ([ q ])
  // =========================================================================

  #syncQueueUI() {
    const snap = this.#tvSnapshotFocus('queue');
    const qst = this.audio.getQueueState();
    const { queue, currentIndex, repeatMode, shuffleEnabled, nextIndex } = qst;
    const count = queue.length;

    // Toolbar badge
    this.dom.opaQ.textContent = count > 0 ? `[ q:${count} ]` : '[ q ]';

    // Player bar & drawer shuffle button
    this.dom.btnShuffle.classList.toggle('is-pink', shuffleEnabled);
    this.dom.qBtnShf.textContent = shuffleEnabled ? 'shf: on' : 'shf: off';
    this.dom.qBtnShf.classList.toggle('is-pink', shuffleEnabled);

    // Player bar & drawer repeat button
    const rptBarText = repeatMode === 'one' ? 'rpt:1' : repeatMode === 'all' ? 'rpt:all' : 'rpt';
    this.dom.btnRepeat.textContent = rptBarText;
    this.dom.btnRepeat.classList.toggle('is-violet', repeatMode === 'all');
    this.dom.btnRepeat.classList.toggle('is-pink', repeatMode === 'one');

    const rptDrawerText =
      repeatMode === 'one' ? 'rpt: one' : repeatMode === 'all' ? 'rpt: all' : 'rpt: off';
    this.dom.qBtnRpt.textContent = rptDrawerText;
    this.dom.qBtnRpt.classList.toggle('is-violet', repeatMode === 'all');
    this.dom.qBtnRpt.classList.toggle('is-pink', repeatMode === 'one');

    // Summary & list rendering
    const totalDur = queue.reduce((acc, t) => acc + (t.duration || 0), 0);
    const durPart = totalDur > 0 ? ` · ${formatDuration(totalDur)}` : '';
    this.dom.qSummary.textContent =
      `queue (${count} track${count === 1 ? '' : 's'}${durPart})`;

    const hasItems = count > 0;
    this.dom.qEmpty.classList.toggle('hidden', hasItems);
    this.dom.qListWrap.classList.toggle('hidden', !hasItems);
    this.dom.qBtnClearUp.disabled = count <= 1;
    this.dom.qBtnClearAll.disabled = !hasItems;

    if (!hasItems) {
      this.dom.qBody.textContent = '';
      if (this._tvNav) this._tvNav.refresh();
      return;
    }

    if (this._qDrag && this._qDrag.mode === 'reorder') {
      this.#cancelQueueDrag();
    }

    const deck = this.audio.getDeckState();
    const tbody = this.dom.qBody;
    tbody.textContent = '';
    const frag = document.createDocumentFragment();

    queue.forEach((song, idx) => {
      const isCurrent = idx === currentIndex;
      const isNext = idx === nextIndex && !isCurrent;
      const tr = el('tr', isCurrent ? 'playing-row' : '');
      tr.dataset.qIdx = String(idx);

      const tdGrip = el('td', 'q-grip', '::');
      tdGrip.title = 'click and hold to drag';

      const tdIdx = el(
        'td',
        'q-idx',
        isCurrent ? (this.audio.isPlaying ? '▶' : '⏸') : String(idx + 1).padStart(2, '0')
      );

      const tdTitle = el('td', 'q-title-cell');
      const btn = el('button', 'row-link', song.title);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        if (this._suppressNextQClick) {
          this._suppressNextQClick = false;
          return;
        }
        if (idx === this.audio.currentIndex) {
          this.audio.togglePlay();
        } else {
          this.audio.playAtIndex(idx);
        }
      });
      tdTitle.appendChild(btn);

      if (song.artist) {
        tdTitle.appendChild(el('span', 'q-sub-meta', `— ${song.artist}`));
      }
      if (isNext) {
        const badgeText = deck.scheduled ? 'sched' : deck.preloadReady ? 'ready' : 'next';
        tdTitle.appendChild(el('span', 'q-next-badge', badgeText));
      } else if (isCurrent && repeatMode === 'one') {
        tdTitle.appendChild(el('span', 'q-next-badge', 'loop 1'));
      }

      const tdDur = el('td', 'q-dur', formatDuration(song.duration));

      const tdActs = el('td', 'q-actions');
      const upBtn = el('button', 'q-act-btn', '↑');
      upBtn.type = 'button';
      upBtn.title = 'move up';
      upBtn.disabled = idx === 0;
      upBtn.addEventListener('click', () => this.audio.moveQueueItem(idx, idx - 1));

      const dnBtn = el('button', 'q-act-btn', '↓');
      dnBtn.type = 'button';
      dnBtn.title = 'move down';
      dnBtn.disabled = idx === count - 1;
      dnBtn.addEventListener('click', () => this.audio.moveQueueItem(idx, idx + 1));

      const rmBtn = el('button', 'q-act-btn', '×');
      rmBtn.type = 'button';
      rmBtn.title = 'remove from queue';
      rmBtn.addEventListener('click', () => this.audio.removeFromQueue(idx));

      tdActs.append(upBtn, dnBtn, rmBtn);
      tr.append(tdGrip, tdIdx, tdTitle, tdDur, tdActs);
      frag.appendChild(tr);
    });

    tbody.appendChild(frag);
    this.#tvRestoreFocus(snap);
    if (this._tvNav) this._tvNav.refresh();
  }

  #bindQueueDragEvents() {
    const tbody = this.dom.qBody;
    const table = tbody.closest('table');
    const scroller = this.dom.qListWrap;
    const panelQ = this.dom.panelQ;
    const qEmpty = this.dom.qEmpty;
    const opaQ = this.dom.opaQ;
    const filesBody = this.dom.filesBody;

    const pointInRect = (x, y, rect, pad = 0) =>
      x >= rect.left - pad &&
      x <= rect.right + pad &&
      y >= rect.top - pad &&
      y <= rect.bottom + pad;

    const createDragGhost = (song) => {
      const ghost = el('div', 'q-drag-ghost');
      ghost.appendChild(el('span', 'q-ghost-grip', '::'));
      ghost.appendChild(el('span', 'q-ghost-title', song?.title || 'track'));
      const badge = el('span', 'q-ghost-badge', '');
      ghost.appendChild(badge);
      document.body.appendChild(ghost);
      return { el: ghost, badge };
    };

    const moveGhost = (drag, clientX, clientY) => {
      if (!drag.ghost) return;
      const rect = drag.ghost.el.getBoundingClientRect();
      const pad = 8;
      const x = Math.max(pad, Math.min(window.innerWidth - rect.width - pad, clientX + 14));
      const y = Math.max(pad, Math.min(window.innerHeight - rect.height - pad, clientY - rect.height / 2));
      drag.ghost.el.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    };

    const setGhostBadge = (drag, text, isActive) => {
      if (!drag.ghost) return;
      drag.ghost.badge.textContent = text;
      drag.ghost.badge.classList.toggle('is-active', Boolean(isActive));
    };

    const createDropSlot = (heightPx) => {
      const tr = el('tr', 'q-drop-slot');
      const td = el('td', 'q-drop-slot-cell');
      td.colSpan = 5;
      const box = el('div', 'q-drop-slot-box');
      box.style.minHeight = `${Math.max(26, Math.round(heightPx || 30))}px`;
      const label = el('span', 'q-drop-slot-label', '');
      box.appendChild(label);
      td.appendChild(box);
      tr.appendChild(td);
      return { row: tr, label };
    };

    const placeDropSlot = (drag, visibleRows, insertPos) => {
      if (!drag.dropSlot) {
        drag.dropSlot = createDropSlot(drag.rowHeight);
      }
      const { row: slotRow, label } = drag.dropSlot;
      const posNum = String(insertPos + 1).padStart(2, '0');
      label.textContent = `drop at #${posNum}`;

      if (drag.insertPos === insertPos && slotRow.parentNode === tbody) {
        return;
      }

      if (insertPos >= visibleRows.length) {
        tbody.appendChild(slotRow);
      } else {
        tbody.insertBefore(slotRow, visibleRows[insertPos]);
      }
      drag.insertPos = insertPos;
    };

    const removeDropSlot = (drag) => {
      if (drag.dropSlot && drag.dropSlot.row.parentNode) {
        drag.dropSlot.row.parentNode.removeChild(drag.dropSlot.row);
      }
      drag.insertPos = null;
    };

    const computeInsertPos = (visibleRows, clientY) => {
      let insertPos = visibleRows.length;
      for (let i = 0; i < visibleRows.length; i++) {
        const rect = visibleRows[i].getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        if (clientY < midY) {
          insertPos = i;
          break;
        }
      }
      return insertPos;
    };

    const autoScrollQueue = (clientY) => {
      const sRect = scroller.getBoundingClientRect();
      if (sRect.height <= 0) return;
      if (clientY < sRect.top + 24) {
        scroller.scrollTop -= 9;
      } else if (clientY > sRect.bottom - 24) {
        scroller.scrollTop += 9;
      }
    };

    const activateDrag = (drag, clientX, clientY) => {
      if (drag.active) return;
      drag.active = true;
      document.body.classList.add('is-q-dragging');

      const qRowSample = tbody.querySelector('tr[data-q-idx]');
      drag.rowHeight =
        (drag.mode === 'reorder'
          ? drag.row.getBoundingClientRect().height
          : qRowSample?.getBoundingClientRect().height) || 30;

      drag.ghost = createDragGhost(drag.song);
      moveGhost(drag, clientX, clientY);

      if (drag.mode === 'reorder') {
        drag.row.classList.add('q-drag-hidden');
        if (table) table.classList.add('is-dragging');
        scroller.classList.add('is-drop-active');
        const visibleRows = Array.from(tbody.querySelectorAll('tr[data-q-idx]:not(.q-drag-hidden)'));
        placeDropSlot(drag, visibleRows, drag.fromIdx);
        setGhostBadge(drag, `→ #${String(drag.fromIdx + 1).padStart(2, '0')}`, true);
      } else {
        drag.row.classList.add('track-dragging');
        opaQ.classList.add('is-drop-target');
        setGhostBadge(drag, 'drag to [ q ]', false);
      }
    };

    const updateDropTarget = (drag, clientX, clientY) => {
      moveGhost(drag, clientX, clientY);

      if (drag.mode === 'reorder') {
        autoScrollQueue(clientY);
        const visibleRows = Array.from(tbody.querySelectorAll('tr[data-q-idx]:not(.q-drag-hidden)'));
        const insertPos = computeInsertPos(visibleRows, clientY);
        placeDropSlot(drag, visibleRows, insertPos);
        setGhostBadge(drag, `→ #${String(insertPos + 1).padStart(2, '0')}`, true);
        drag.dropKind = 'reorder';
        return;
      }

      // Enqueue mode: dragging a track from the album table into the queue
      const overQBtn = pointInRect(clientX, clientY, opaQ.getBoundingClientRect(), 4);
      if (overQBtn && this.state.activeDrawer !== 'q') {
        this.#setDrawer('q');
        this.#syncQueueUI();
      }

      const drawerOpen = this.state.activeDrawer === 'q' && !panelQ.classList.contains('hidden');
      const overPanel = drawerOpen && pointInRect(clientX, clientY, panelQ.getBoundingClientRect(), 8);

      if (overPanel) {
        const hasQueueItems = !scroller.classList.contains('hidden');
        if (hasQueueItems) {
          qEmpty.classList.remove('is-drop-active');
          scroller.classList.add('is-drop-active');
          autoScrollQueue(clientY);
          const visibleRows = Array.from(tbody.querySelectorAll('tr[data-q-idx]'));
          const insertPos = computeInsertPos(visibleRows, clientY);
          placeDropSlot(drag, visibleRows, insertPos);
          setGhostBadge(drag, `→ #${String(insertPos + 1).padStart(2, '0')}`, true);
          drag.dropKind = 'slot';
        } else {
          removeDropSlot(drag);
          scroller.classList.remove('is-drop-active');
          qEmpty.classList.add('is-drop-active');
          setGhostBadge(drag, '+ start queue', true);
          drag.dropKind = 'empty';
        }
        return;
      }

      removeDropSlot(drag);
      scroller.classList.remove('is-drop-active');
      qEmpty.classList.remove('is-drop-active');

      if (overQBtn) {
        setGhostBadge(drag, '+ queue', true);
        drag.dropKind = 'qbtn';
      } else {
        setGhostBadge(drag, drawerOpen ? 'drop in queue' : 'drag to [ q ]', false);
        drag.dropKind = null;
      }
    };

    const onPointerMove = (e) => {
      const drag = this._qDrag;
      if (!drag || e.pointerId !== drag.pointerId) return;
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      const dist = Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY);
      const threshold = drag.mode === 'reorder' ? 5 : 6;
      if (!drag.active && dist >= threshold) {
        clearTimeout(drag.holdTimer);
        activateDrag(drag, e.clientX, e.clientY);
      }
      if (drag.active) {
        e.preventDefault();
        updateDropTarget(drag, e.clientX, e.clientY);
      }
    };

    const finishDrag = (e, commit) => {
      const drag = this._qDrag;
      if (!drag || (e && e.pointerId !== drag.pointerId)) return;

      clearTimeout(drag.holdTimer);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);

      const wasActive = drag.active;
      const { mode, fromIdx, song, insertPos, dropKind } = drag;

      document.body.classList.remove('is-q-dragging');
      drag.row.classList.remove('q-drag-hidden', 'track-dragging');
      if (table) table.classList.remove('is-dragging');
      scroller.classList.remove('is-drop-active');
      qEmpty.classList.remove('is-drop-active');
      opaQ.classList.remove('is-drop-target');
      removeDropSlot(drag);
      if (drag.ghost && drag.ghost.el.parentNode) {
        drag.ghost.el.parentNode.removeChild(drag.ghost.el);
      }
      this._qDrag = null;

      if (wasActive) {
        if (mode === 'reorder') {
          this._suppressNextQClick = true;
          setTimeout(() => {
            this._suppressNextQClick = false;
          }, 0);

          if (commit && insertPos !== null && insertPos !== fromIdx) {
            this.audio.moveQueueItem(fromIdx, insertPos);
          }
        } else {
          this._suppressNextTrackClick = true;
          setTimeout(() => {
            this._suppressNextTrackClick = false;
          }, 0);

          if (commit && song) {
            if (dropKind === 'slot' && insertPos !== null) {
              this.audio.enqueue(song, { index: insertPos });
              this.#showToast(`queued at #${insertPos + 1}: ${song.title}`, 'info');
            } else if (dropKind === 'empty' || dropKind === 'qbtn') {
              this.audio.enqueue(song, { playNext: false });
              this.#showToast(`queued: ${song.title}`, 'info');
            }
          }
        }
      }
    };

    const onPointerUp = (e) => finishDrag(e, true);
    const onPointerCancel = (e) => finishDrag(e, false);

    this._cancelQueueDragFn = () => finishDrag(null, false);

    const startTrackingDrag = (drag) => {
      if (this._qDrag) this.#cancelQueueDrag();
      this._qDrag = drag;
      window.addEventListener('pointermove', onPointerMove, { passive: false });
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);
    };

    // 1) Reorder tracks already inside the queue ([ q ])
    tbody.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('.q-actions')) return;
      const row = e.target.closest('tr[data-q-idx]');
      if (!row) return;

      const fromIdx = Number(row.dataset.qIdx);
      if (!Number.isInteger(fromIdx)) return;
      const song = this.audio.queue[fromIdx];
      if (!song) return;

      const drag = {
        mode: 'reorder',
        fromIdx,
        song,
        row,
        rowHeight: 30,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        active: false,
        insertPos: null,
        dropKind: null,
        ghost: null,
        dropSlot: null,
        holdTimer: null,
      };
      drag.holdTimer = setTimeout(() => {
        if (this._qDrag === drag && !drag.active) {
          activateDrag(drag, drag.lastX, drag.lastY);
          updateDropTarget(drag, drag.lastX, drag.lastY);
        }
      }, 140);

      startTrackingDrag(drag);
    });

    // 2) Drag tracks from the album track list into the queue
    filesBody.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (this.state.level !== 'album') return;
      if (e.target.closest('.row-q-btn')) return;
      const row = e.target.closest('tr[data-song-id]');
      if (!row) return;

      const songId = row.dataset.songId;
      const song = this.state.displayedTracks.find((s) => s.id === songId);
      if (!song) return;

      const drag = {
        mode: 'enqueue',
        fromIdx: -1,
        song,
        row,
        rowHeight: 30,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        active: false,
        insertPos: null,
        dropKind: null,
        ghost: null,
        dropSlot: null,
        holdTimer: null,
      };

      startTrackingDrag(drag);
    });
  }

  #cancelQueueDrag() {
    if (this._cancelQueueDragFn) {
      this._cancelQueueDragFn();
    }
  }

  // =========================================================================
  // AUDIO DSP DRAWER (🎺)
  // =========================================================================

  #buildEqRack() {
    const rack = this.dom.dspEqSliders;
    rack.textContent = '';

    const makeCol = (label, isPreamp, onInput, onReset) => {
      const col = el('div', `eq-col${isPreamp ? ' eq-preamp' : ''}`);
      const dbOut = el('span', 'eq-db', '0.0');
      const wrap = el('div', 'eq-slider-wrap');
      const input = document.createElement('input');
      input.type = 'range';
      input.className = 'eq-slider';
      input.min = '-12';
      input.max = '12';
      input.step = '0.5';
      input.value = '0';
      input.title = `${label} dB (double-click to reset)`;
      input.addEventListener('input', () => onInput(parseFloat(input.value)));
      input.addEventListener('dblclick', () => onReset());
      wrap.appendChild(input);
      const freqLbl = el('span', 'eq-freq', label);
      col.append(dbOut, wrap, freqLbl);
      rack.appendChild(col);
      return { input, dbOut };
    };

    const preamp = makeCol(
      'pre',
      true,
      (val) => this.audio.setPreamp(val),
      () => this.audio.setPreamp(0)
    );

    const bands = EQ_BANDS.map((band, idx) =>
      makeCol(
        band.label,
        false,
        (val) => this.audio.setEqBand(idx, val),
        () => this.audio.setEqBand(idx, 0)
      )
    );

    this._eqControls = { preamp, bands };
  }

  #buildTranscodeSelectors() {
    const tc = this.audio.getTranscodeState();

    this.dom.tcFormat.textContent = '';
    for (const fmt of tc.formats) {
      const opt = document.createElement('option');
      opt.value = fmt.id;
      opt.textContent = fmt.label;
      this.dom.tcFormat.appendChild(opt);
    }

    this.dom.tcBitrate.textContent = '';
    for (const kbps of tc.bitrates) {
      const opt = document.createElement('option');
      opt.value = String(kbps);
      opt.textContent = `${kbps} kbps`;
      this.dom.tcBitrate.appendChild(opt);
    }

    this.dom.tcFallbackFormat.textContent = '';
    for (const fmt of tc.fallbackFormats) {
      const opt = document.createElement('option');
      opt.value = fmt.id;
      opt.textContent = fmt.label;
      this.dom.tcFallbackFormat.appendChild(opt);
    }
  }

  #syncTranscodeUI() {
    const tc = this.audio.getTranscodeState();
    const isRaw = tc.format === 'raw';
    const fbDisabled = !isRaw || !tc.autoFallback;
    const bitrateApplicable =
      tc.formatSpec.supportsBitrate || (isRaw && tc.autoFallback && tc.fallbackSpec.supportsBitrate);

    this.dom.tcFormat.value = tc.format;
    this.dom.tcBitrate.value = String(tc.bitrate);
    this.dom.tcBitrate.disabled = !bitrateApplicable;
    this.dom.tcBitrateLabel.classList.toggle('is-disabled', !bitrateApplicable);

    this.dom.tcAutoFallback.checked = tc.autoFallback;
    this.dom.tcAutoFallback.disabled = !isRaw;
    this.dom.tcFallbackFormat.value = tc.fallbackFormat;
    this.dom.tcFallbackFormat.disabled = fbDisabled;
    this.dom.tcFallbackLabel.classList.toggle('is-disabled', fbDisabled);

    const active = tc.activeStream;
    let pillText = 'active: idle';
    let isFallbackPill = false;
    if (this.audio.isLoading && !active) {
      pillText = 'active: loading...';
    } else if (active) {
      if (active.isFallback) {
        pillText = `active: ${active.label} (auto fallback)`;
        isFallbackPill = true;
      } else {
        pillText = `active: ${active.label}`;
      }
    }
    this.dom.tcActiveStatus.textContent = pillText;
    this.dom.tcActiveStatus.classList.toggle('is-fallback', isFallbackPill);

    const describeSpec = (spec) =>
      spec.supportsBitrate ? `${spec.label} @ ${tc.bitrate} kbps` : spec.label;

    const pendingSuffix =
      this.audio.currentTrack && this.audio.activeBuffer ? ' · applies to next track' : '';
    if (!isRaw) {
      const passthroughHint = tc.format === 'flac' ? ' (already-flac tracks pass through raw)' : '';
      this.dom.tcStatusNote.textContent =
        `transcoding streams via navidrome to ${describeSpec(tc.formatSpec)}${passthroughHint}${pendingSuffix}`;
    } else if (tc.autoFallback) {
      const activeFallbackDetail = active?.isFallback && active.reason
        ? ` · current track: ${active.reason}`
        : '';
      this.dom.tcStatusNote.textContent =
        `streams original raw files; auto-falls back to ${describeSpec(tc.fallbackSpec)} if browser cannot decode${activeFallbackDetail}`;
    } else {
      this.dom.tcStatusNote.textContent =
        'streams original raw files only (auto fallback off — unsupported codecs like alac on windows will error)';
    }
  }

  #syncDeckUI() {
    const deck = this.audio.getDeckState();
    let standbyText = 'idle';
    if (deck.preloadedTrack) {
      const prefix = deck.scheduled
        ? 'scheduled'
        : deck.preloadReady
          ? 'ready'
          : 'decoding';
      standbyText = `${prefix} — ${deck.preloadedTrack.title}`;
    } else if (!deck.gaplessEnabled && deck.crossfadeSec === 0) {
      standbyText = 'off';
    }
    this.dom.dspDeckStatus.textContent = `deck ${deck.activeDeckId.toLowerCase()} · standby: ${standbyText}`;
  }

  #syncDspUI() {
    const st = this.audio.getDspState();
    const { dsp, wasm } = st;

    // Bypass button
    this.dom.dspBypassAll.textContent = dsp.bypassAll ? 'bypass all dsp: ON' : 'bypass all dsp: off';
    this.dom.dspBypassAll.classList.toggle('dsp-bypass-active', dsp.bypassAll);

    // CORS fallback notice
    if (st.audioMode !== 'webaudio') {
      this.dom.dspModeNote.textContent =
        'CORS fallback active — Web Audio EQ/Reverb/WASM activate behind Caddy or CORS-enabled Navidrome';
      this.dom.dspModeNote.classList.remove('hidden');
    } else {
      this.dom.dspModeNote.classList.add('hidden');
    }

    // Dual-deck controls
    this.dom.dspGapless.checked = st.gaplessEnabled;
    this.dom.dspCrossfade.value = String(st.crossfadeSec);
    this.dom.dspCrossfadeVal.textContent = `${st.crossfadeSec.toFixed(1)}s`;

    // Speed & Pitch
    const isIndep = st.pitchMode === 'independent';
    this.dom.dspModeLinked.classList.toggle('active', !isIndep);
    this.dom.dspModeIndep.classList.toggle('active', isIndep);
    this.dom.dspSpeed.value = String(st.speed);
    this.dom.dspSpeedVal.textContent = `${st.speed.toFixed(2)}x`;

    const effPitch = st.effectivePitchSemitones;
    const pitchSign = effPitch > 0.04 ? '+' : '';
    this.dom.dspPitch.disabled = !isIndep || !wasm.supported || st.audioMode !== 'webaudio';
    this.dom.dspPitch.value = String(
      Math.max(-12, Math.min(12, Math.round(effPitch * 10) / 10))
    );
    this.dom.dspPitchVal.textContent = `${pitchSign}${effPitch.toFixed(1)} st`;

    if (!isIndep) {
      this.dom.dspWasmStatus.textContent =
        `mode: vinyl linked (${st.speed.toFixed(2)}x -> ${pitchSign}${effPitch.toFixed(1)} st)`;
    } else if (!wasm.supported) {
      this.dom.dspWasmStatus.textContent =
        'wasm unavailable on non-HTTPS LAN — using browser native pitch-preserved tempo';
    } else if (wasm.status === 'loading') {
      this.dom.dspWasmStatus.textContent = 'wasm: loading Signalsmith Stretch AudioWorklet...';
    } else if (wasm.status === 'error') {
      this.dom.dspWasmStatus.textContent = `wasm error: ${wasm.errorMessage}`;
    } else if (wasm.isActive) {
      const compSign = wasm.activeSemitones > 0 ? '+' : '';
      this.dom.dspWasmStatus.textContent =
        `wasm: Signalsmith Stretch active (live shift ${compSign}${wasm.activeSemitones.toFixed(1)} st)`;
    } else {
      this.dom.dspWasmStatus.textContent =
        'wasm: Signalsmith Stretch ready (true bypass while neutral)';
    }

    // Reverb & Limiter
    this.dom.dspRevOn.checked = dsp.reverbEnabled;
    this.dom.dspRevPreset.value = dsp.reverbPreset;
    const wetPct = Math.round(dsp.reverbWet * 100);
    this.dom.dspRevWet.value = String(wetPct);
    this.dom.dspRevWetVal.textContent = `${wetPct}%`;
    this.dom.dspRevDecay.value = String(dsp.reverbDecay);
    this.dom.dspRevDecayVal.textContent = `${dsp.reverbDecay.toFixed(1)}s`;
    this.dom.dspLimiter.value = dsp.limiterMode;
    this.dom.dspGr.textContent = `gr: ${this.audio.getLimiterReductionDb().toFixed(1)} db`;

    // 10-Band EQ
    this.dom.dspEqOn.checked = dsp.eqEnabled;
    this.dom.dspEqPreset.value = dsp.eqPreset;
    this.dom.dspEqSliders.classList.toggle('eq-disabled', !dsp.eqEnabled || dsp.bypassAll);

    if (this._eqControls) {
      const fmtDb = (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}`;
      this._eqControls.preamp.input.value = String(dsp.preampDb);
      this._eqControls.preamp.dbOut.textContent = fmtDb(dsp.preampDb);
      for (let i = 0; i < this._eqControls.bands.length; i++) {
        const val = dsp.bands[i] || 0;
        this._eqControls.bands[i].input.value = String(val);
        this._eqControls.bands[i].dbOut.textContent = fmtDb(val);
      }
    }

    // ReplayGain
    const rg = st.replayGain;
    if (rg) {
      const fmtSigned = (v) => `${v > 0.04 ? '+' : ''}${v.toFixed(1)} db`;
      this.dom.dspRgMode.value = rg.mode;
      this.dom.dspRgClip.checked = rg.preventClipping;
      this.dom.dspRgPreamp.value = String(rg.preampDb);
      this.dom.dspRgPreampVal.textContent = fmtSigned(rg.preampDb);
      this.dom.dspRgFallback.value = String(rg.fallbackDb);
      this.dom.dspRgFallbackVal.textContent = fmtSigned(rg.fallbackDb);

      const info = rg.info;
      if (dsp.bypassAll) {
        this.dom.dspRgInfo.textContent = 'applied: 0.0 db (bypassed by bypass all dsp)';
      } else if (rg.mode === 'off') {
        this.dom.dspRgInfo.textContent = 'replaygain: off (0.0 db)';
      } else if (!this.audio.currentTrack) {
        this.dom.dspRgInfo.textContent = `replaygain: ${rg.mode} mode (waiting for track)`;
      } else if (info) {
        const parts = [info.source];
        if (info.baseGainDb) parts.push(`base ${fmtSigned(info.baseGainDb)}`);
        if (info.peak) parts.push(`peak ${info.peak.toFixed(2)}${info.peakSource === 'buffer' ? ' buf' : ''}`);
        if (info.clampedDb < -0.05) parts.push(`clamped ${info.clampedDb.toFixed(1)} db`);
        this.dom.dspRgInfo.textContent = `applied: ${fmtSigned(info.appliedDb)} (${parts.join(' · ')})`;
      }
    }
  }

  #applyTreeVisibility() {
    this.dom.tree.classList.toggle('hidden', !this.state.treeOpen);
    this.dom.btnTreeToggle.classList.toggle('active', this.state.treeOpen);
    if (this.uiMode === 'tv' && this._tvNav) {
      this._tvNav.refresh();
      const active = document.activeElement;
      if (!this.state.treeOpen && active && this.dom.tree.contains(active)) {
        this.#tvFocusTable();
      }
    }
  }

  #togglePlayerBar() {
    this.state.playerCollapsed = !this.state.playerCollapsed;
    this.dom.widget.classList.toggle('collapsed', this.state.playerCollapsed);
    this.dom.appView.classList.toggle('player-collapsed', this.state.playerCollapsed);
    this.dom.btnPlayerExpand.classList.toggle('hidden', !this.state.playerCollapsed);
    if (this.uiMode === 'tv' && this._tvNav) {
      this._tvNav.refresh();
      const active = document.activeElement;
      if (this.state.playerCollapsed && active && this.dom.widget.contains(active)) {
        this.#tvFocusTable();
      }
    }
  }

  #openLightbox(src) {
    this.dom.lightboxImg.src = src;
    this.dom.lightbox.classList.remove('hidden');
    if (this.uiMode === 'tv' && this._tvNav) {
      this._tvNav.setScope([this.dom.lightbox]);
      this._tvNav.focus(this.dom.lightbox);
    }
  }

  #showToast(message, kind = 'error') {
    this.dom.toast.textContent = message;
    this.dom.toast.classList.toggle('is-info', kind === 'info');
    this.dom.toast.classList.remove('hidden');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      this.dom.toast.classList.add('hidden');
    }, kind === 'info' ? 2400 : 5000);
  }

  #setBrowserStatus(message, isError = false) {
    if (!message) {
      this.dom.browserStatus.classList.add('hidden');
      this.dom.browserStatus.classList.remove('is-error');
      return;
    }
    this.dom.browserStatus.textContent = message;
    this.dom.browserStatus.classList.remove('hidden');
    this.dom.browserStatus.classList.toggle('is-error', isError);
  }

  // =========================================================================
  // ROUTING: Artist -> Album -> Tracks
  // =========================================================================

  #isStandalonePwa() {
    return (
      window.navigator?.standalone === true ||
      window.matchMedia?.('(display-mode: standalone)').matches === true
    );
  }

  #isValidRoute(route) {
    return Boolean(
      route &&
      typeof route === 'object' &&
      (route.level === 'root' ||
        (route.level === 'artist' && route.artistId) ||
        (route.level === 'album' && route.artistId && route.albumId))
    );
  }

  #currentRoute() {
    return {
      level: this.state.level || 'root',
      artistId: this.state.artistId || null,
      albumId: this.state.albumId || null,
    };
  }

  #routeKey(route) {
    if (!route || route.level === 'root') return 'root';
    if (route.level === 'artist') return `artist:${route.artistId}`;
    if (route.level === 'album') return `album:${route.artistId}:${route.albumId}`;
    return 'root';
  }

  #routeToHash(route) {
    if (!route || route.level === 'root') return '#/';
    if (route.level === 'artist') return `#/artist/${encodeURIComponent(route.artistId)}`;
    return `#/artist/${encodeURIComponent(route.artistId)}/album/${encodeURIComponent(route.albumId)}`;
  }

  #navigateToRoute(route, { replace = false } = {}) {
    if (!this.#isValidRoute(route)) return;
    if (this.#routeKey(route) === this.#routeKey(this.#currentRoute())) {
      return;
    }

    // Use History API instead of window.location.hash assignment; on iOS standalone
    // PWAs omit the URL arg completely so WebKit never triggers a page reload.
    try {
      const fn = replace ? 'replaceState' : 'pushState';
      if (this.#isStandalonePwa()) {
        window.history[fn](route, '');
      } else {
        window.history[fn](route, '', this.#routeToHash(route));
      }
    } catch {
      // ignore history errors
    }

    this.#handleRoute({ route });
  }

  navigateToRoot() {
    this.#navigateToRoute({ level: 'root', artistId: null, albumId: null });
  }

  navigateToArtist(artistId) {
    this.#navigateToRoute({ level: 'artist', artistId, albumId: null });
  }

  navigateToAlbum(artistId, albumId) {
    this.#navigateToRoute({ level: 'album', artistId, albumId });
  }

  #navigateUp() {
    if (this.state.level === 'album' && this.state.artistId) {
      this.navigateToArtist(this.state.artistId);
    } else if (this.state.level === 'artist') {
      this.navigateToRoot();
    }
  }

  #parseHash() {
    const raw = (window.location.hash || '#/').replace(/^#\/?/, '');
    const parts = raw.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
    if (parts[0] === 'artist' && parts[1] && parts[2] === 'album' && parts[3]) {
      return { level: 'album', artistId: parts[1], albumId: parts[3] };
    }
    if (parts[0] === 'artist' && parts[1]) {
      return { level: 'artist', artistId: parts[1], albumId: null };
    }
    return { level: 'root', artistId: null, albumId: null };
  }

  async #handleRoute({ forceRefresh = false, route: explicitRoute = null } = {}) {
    this._routeGen = (this._routeGen || 0) + 1;
    const gen = this._routeGen;
    const route = this.#isValidRoute(explicitRoute)
      ? explicitRoute
      : forceRefresh
        ? this.#currentRoute()
        : this.#parseHash();
    this.state.level = route.level;
    this.state.artistId = route.artistId;
    this.state.albumId = route.albumId;
    if (this.dom.filesWrap) {
      this.dom.filesWrap.scrollTop = 0;
    }

    if (route.level === 'root') {
      this.state.currentArtist = null;
      this.state.currentAlbum = null;
      this.dom.albumHeader.classList.add('hidden');
      this.#setBrowserStatus('');
      this.#renderBreadcrumbs();
      this.#renderTree();
      this.#renderCurrentTable();
      document.title = '/ // emp';
      this.#tvFocusTable();
      return;
    }

    if (route.level === 'artist') {
      this.state.currentAlbum = null;
      this.dom.albumHeader.classList.add('hidden');
      this.state.expandedArtists.add(route.artistId);
      this.#setBrowserStatus('Loading albums...');
      try {
        const artist = await this.api.getArtist(route.artistId, { forceRefresh });
        if (gen !== this._routeGen) return;
        this.state.currentArtist = artist;
        this.#setBrowserStatus('');
        this.#renderBreadcrumbs();
        this.#renderTree();
        this.#renderCurrentTable();
        document.title = `${this.state.currentArtist.name}/ // emp`;
        this.#tvFocusTable();
      } catch (err) {
        if (gen !== this._routeGen) return;
        this.#setBrowserStatus(err.message || 'Could not load artist.', true);
      }
      return;
    }

    if (route.level === 'album') {
      this.state.expandedArtists.add(route.artistId);
      this.#setBrowserStatus('Loading tracks...');
      try {
        const [artist, album] = await Promise.all([
          this.api.getArtist(route.artistId, { forceRefresh }).catch(() => null),
          this.api.getAlbum(route.albumId, { forceRefresh }),
        ]);
        if (gen !== this._routeGen) return;
        this.state.currentArtist = artist || {
          id: route.artistId,
          name: album.artist || 'Artist',
          albums: [],
        };
        this.state.currentAlbum = album;
        this.#setBrowserStatus('');
        this.#renderAlbumHeader(album);
        this.#renderBreadcrumbs();
        this.#renderTree();
        this.#renderCurrentTable();
        document.title = `${album.name} — ${album.artist} // emp`;
        this.#tvFocusTable();
      } catch (err) {
        if (gen !== this._routeGen) return;
        this.#setBrowserStatus(err.message || 'Could not load album.', true);
      }
    }
  }

  // =========================================================================
  // BREADCRUMBS & DIRECTORY TREE
  // =========================================================================

  #renderBreadcrumbs() {
    const container = this.dom.breadcrumbs;
    container.textContent = '';

    const rootBtn = el('button', 'crumb', '/');
    rootBtn.type = 'button';
    rootBtn.addEventListener('click', () => this.navigateToRoot());
    container.appendChild(rootBtn);

    if (this.state.currentArtist) {
      container.appendChild(el('span', 'crumb-sep', '>'));
      const artBtn = el('button', 'crumb', this.state.currentArtist.name);
      artBtn.type = 'button';
      artBtn.addEventListener('click', () => this.navigateToArtist(this.state.currentArtist.id));
      container.appendChild(artBtn);
    }

    if (this.state.currentAlbum) {
      container.appendChild(el('span', 'crumb-sep', '>'));
      const albBtn = el('button', 'crumb', this.state.currentAlbum.name);
      albBtn.type = 'button';
      albBtn.addEventListener('click', () =>
        this.navigateToAlbum(this.state.artistId, this.state.currentAlbum.id)
      );
      container.appendChild(albBtn);
    }

    this.dom.footerUp.disabled = this.state.level === 'root';
  }

  #renderTree() {
    const snap = this.#tvSnapshotFocus('tree');
    const list = this.dom.treeList;
    list.textContent = '';

    const q = this.state.filter;
    const artists = q
      ? this.state.artists.filter((a) => {
          if (a.name.toLowerCase().includes(q)) return true;
          const cached = this.api.cache.artistById.get(a.id);
          if (cached && cached.albums.some((alb) => alb.name.toLowerCase().includes(q))) {
            return true;
          }
          return false;
        })
      : this.state.artists;

    this.dom.treeCount.textContent = `${artists.length}`;

    const frag = document.createDocumentFragment();
    for (const artist of artists) {
      const node = el('div', 'tree-node');
      const expanded = this.state.expandedArtists.has(artist.id);
      const isActiveArtist =
        this.state.level === 'artist' && this.state.artistId === artist.id;

      const row = el('div', `tree-row${isActiveArtist ? ' active' : ''}`);
      row.dataset.artistId = artist.id;
      if (this.uiMode === 'tv') row.tabIndex = 0;

      const expBtn = el('button', 'tree-exp', expanded ? '−' : '+');
      expBtn.type = 'button';
      expBtn.title = expanded ? 'Collapse artist' : 'Expand artist albums';
      expBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await this.#toggleTreeArtist(artist.id);
      });

      const link = el('span', 'tree-link', `${artist.name}/`);
      link.title = artist.name;
      const meta = el('span', 'tree-meta', artist.albumCount > 0 ? String(artist.albumCount) : '');

      row.append(expBtn, link, meta);
      row.addEventListener('click', () => {
        this.state.expandedArtists.add(artist.id);
        this.navigateToArtist(artist.id);
      });
      node.appendChild(row);

      if (expanded) {
        const children = el('div', 'tree-children');
        const cachedArtist = this.api.cache.artistById.get(artist.id);

        if (cachedArtist) {
          const albums = cachedArtist.albums
            .slice()
            .sort((a, b) => (a.year || 9999) - (b.year || 9999) || a.name.localeCompare(b.name));

          if (albums.length === 0) {
            children.appendChild(el('div', 'tree-loading', '(no albums)'));
          } else {
            for (const alb of albums) {
              const isActiveAlbum =
                this.state.level === 'album' && this.state.albumId === alb.id;
              const albRow = el('div', `tree-album-row${isActiveAlbum ? ' active' : ''}`);
              albRow.dataset.albumId = alb.id;
              if (this.uiMode === 'tv') albRow.tabIndex = 0;

              const bullet = el('span', 'tree-bullet', '├');
              const albLink = el('span', 'tree-link', `${alb.name}/`);
              albLink.title = alb.year ? `${alb.name} (${alb.year})` : alb.name;
              const albMeta = el('span', 'tree-meta', alb.year ? String(alb.year) : '');

              albRow.append(bullet, albLink, albMeta);
              albRow.addEventListener('click', (e) => {
                e.stopPropagation();
                this.navigateToAlbum(artist.id, alb.id);
              });
              children.appendChild(albRow);
            }
          }
        } else {
          children.appendChild(el('div', 'tree-loading', 'loading...'));
          this.#lazyLoadTreeArtist(artist.id);
        }

        node.appendChild(children);
      }

      frag.appendChild(node);
    }

    list.appendChild(frag);
    this.#tvRestoreFocus(snap);
    if (this._tvNav) this._tvNav.refresh();
  }

  async #toggleTreeArtist(artistId) {
    if (this.state.expandedArtists.has(artistId)) {
      this.state.expandedArtists.delete(artistId);
      this.#renderTree();
      return;
    }
    this.state.expandedArtists.add(artistId);
    this.#renderTree();
    await this.#lazyLoadTreeArtist(artistId);
  }

  async #lazyLoadTreeArtist(artistId) {
    if (
      this.api.cache.artistById.has(artistId) ||
      this.state.loadingTreeArtists.has(artistId)
    ) {
      return;
    }
    this.state.loadingTreeArtists.add(artistId);
    try {
      await this.api.getArtist(artistId);
    } catch {
      // ignore tree preload failure
    } finally {
      this.state.loadingTreeArtists.delete(artistId);
      this.#renderTree();
    }
  }

  #locateInTree() {
    if (!this.state.treeOpen) {
      this.state.treeOpen = true;
      this.#applyTreeVisibility();
    }
    const selector = this.state.albumId
      ? `.tree-album-row[data-album-id="${CSS.escape(this.state.albumId)}"]`
      : this.state.artistId
        ? `.tree-row[data-artist-id="${CSS.escape(this.state.artistId)}"]`
        : null;
    if (!selector) {
      this.dom.treeList.scrollTop = 0;
      return;
    }
    const target = this.dom.treeList.querySelector(selector);
    if (target) {
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  // =========================================================================
  // FILE BROWSER TABLES (Artist -> Album -> Tracks)
  // =========================================================================

  #renderAlbumHeader(album) {
    this.dom.albumHeader.classList.remove('hidden');
    if (album.coverArt) {
      const artUrl = this.api.getCoverArtUrl(album.coverArt, 300);
      this.dom.albumCover.src = artUrl;
      this.dom.albumCover.alt = album.name;
      this.dom.albumCover.classList.remove('hidden');
    } else {
      this.dom.albumCover.removeAttribute('src');
      this.dom.albumCover.classList.add('hidden');
    }

    this.dom.albumTitle.textContent = album.name;
    const discCount = new Set(album.songs.map((s) => s.discNumber || 1)).size;
    const pieces = [
      album.artist,
      album.year ? String(album.year) : null,
      discCount > 1 ? `${discCount} discs` : null,
      `${album.songs.length} track${album.songs.length === 1 ? '' : 's'}`,
      formatDuration(album.duration),
      album.genre || null,
    ].filter(Boolean);
    this.dom.albumSub.textContent = pieces.join('  ·  ');
  }

  #getArtSignature(coverArtId) {
    if (!coverArtId) return Promise.resolve(null);
    if (this._artSigCache.has(coverArtId)) {
      return this._artSigCache.get(coverArtId);
    }

    const promise = (async () => {
      try {
        const url = this.api.getCoverArtUrl(coverArtId, 64);
        if (!url) return null;
        const res = await fetch(url, { method: 'GET', credentials: 'omit' });
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        if (!res.ok || !contentType.startsWith('image/')) {
          return null;
        }
        const buf = await res.arrayBuffer();
        const bytes = new Uint8Array(buf);
        if (bytes.length === 0) return null;
        const byteHash = hashBytesFnv1a(bytes);
        const pixels = await decodeImagePixels16(new Blob([bytes], { type: contentType }));
        return { byteLength: bytes.length, byteHash, pixels };
      } catch {
        return null;
      }
    })();

    this._artSigCache.set(coverArtId, promise);
    return promise;
  }

  async #resolveAlbumDiscArt(album) {
    if (!album || !Array.isArray(album.discs) || album.discs.length <= 1) {
      return { hasDifferentArt: false, discArtByDisc: new Map() };
    }

    if (this._albumDiscArtCache.has(album.id)) {
      return this._albumDiscArtCache.get(album.id);
    }

    const discArtByDisc = new Map();
    const candidateIds = new Set();
    if (album.coverArt) candidateIds.add(album.coverArt);
    for (const d of album.discs) {
      const artId = d.coverArt || album.coverArt || '';
      discArtByDisc.set(d.disc, artId);
      if (artId) candidateIds.add(artId);
    }

    if (candidateIds.size <= 1) {
      const result = { hasDifferentArt: false, discArtByDisc };
      this._albumDiscArtCache.set(album.id, result);
      return result;
    }

    const ids = Array.from(candidateIds);
    const sigEntries = await Promise.all(
      ids.map(async (id) => [id, await this.#getArtSignature(id)])
    );
    const sigMap = new Map(sigEntries);

    const albumSig = album.coverArt ? sigMap.get(album.coverArt) : null;
    const discSigs = album.discs.map((d) => {
      const id = discArtByDisc.get(d.disc) || '';
      return { disc: d, id, sig: id ? sigMap.get(id) : null };
    });

    const resolvedDiscSigs = discSigs.filter((x) => x.sig !== null);
    let hasDifferentArt = false;

    if (resolvedDiscSigs.length > 0) {
      if (albumSig) {
        for (const entry of resolvedDiscSigs) {
          if (!areArtSignaturesEqual(albumSig, entry.sig)) {
            hasDifferentArt = true;
            break;
          }
        }
      }
      if (!hasDifferentArt && resolvedDiscSigs.length > 1) {
        const firstSig = resolvedDiscSigs[0].sig;
        for (let i = 1; i < resolvedDiscSigs.length; i++) {
          if (!areArtSignaturesEqual(firstSig, resolvedDiscSigs[i].sig)) {
            hasDifferentArt = true;
            break;
          }
        }
      }
    } else {
      hasDifferentArt = album.discs.some((d) => {
        const id = discArtByDisc.get(d.disc) || '';
        return (
          Boolean(id) &&
          id !== album.coverArt &&
          (d.explicitDiscCover || id.startsWith('dc-'))
        );
      });
    }

    const result = { hasDifferentArt, discArtByDisc };
    this._albumDiscArtCache.set(album.id, result);
    return result;
  }

  #createDiscCoverElement(coverArtId, label) {
    const img = el('img', 'disc-cover');
    img.src = this.api.getCoverArtUrl(coverArtId, 300);
    img.alt = label;
    img.title = `${label} — click to enlarge`;
    img.loading = 'lazy';
    img.addEventListener('click', (e) => {
      e.stopPropagation();
      if (img.src) this.#openLightbox(img.src);
    });
    img.addEventListener('error', () => {
      img.classList.add('hidden');
    });
    return img;
  }

  #buildDiscSeparatorRow(group, discInfo, discArtId, showDiscArt, isFirst, colCount) {
    const tr = el(
      'tr',
      `disc-sep-row${showDiscArt && discArtId ? ' has-art' : ''}${isFirst ? ' is-first' : ''}`
    );
    tr.dataset.disc = String(group.disc);

    const td = el('td', 'disc-sep-cell');
    td.colSpan = colCount;

    const inner = el('div', 'disc-sep-inner');
    const discLabel = `disc ${group.disc}`;
    const discTitle = discInfo?.title || '';
    const fullLabel = discTitle ? `${discLabel} — ${discTitle}` : discLabel;

    if (showDiscArt && discArtId) {
      inner.appendChild(this.#createDiscCoverElement(discArtId, fullLabel));
    }

    const info = el('div', 'disc-sep-info');
    const heading = el('div', 'disc-sep-heading');
    heading.appendChild(el('span', 'disc-sep-label', discLabel));
    if (discTitle) {
      heading.appendChild(el('span', 'disc-sep-title', `— ${discTitle}`));
    }

    const groupTracks = group.entries.map((e) => e.song);
    const discDur = groupTracks.reduce((acc, s) => acc + (s.duration || 0), 0);
    const metaText = `${groupTracks.length} track${groupTracks.length === 1 ? '' : 's'} · ${formatDuration(discDur)}`;
    info.append(heading, el('div', 'disc-sep-meta', metaText));

    const actions = el('div', 'disc-sep-actions');
    const playBtn = el('button', 'hw-btn dsp-sm-btn', '▶ play');
    playBtn.type = 'button';
    playBtn.title = `play ${discLabel}`;
    playBtn.addEventListener('click', () => {
      if (groupTracks.length > 0) {
        this.audio.playTrack(groupTracks[0], groupTracks, 0);
      }
    });

    const queueBtn = el('button', 'hw-btn dsp-sm-btn', '+q');
    queueBtn.type = 'button';
    queueBtn.title = `queue ${discLabel} (shift+click: play next)`;
    queueBtn.addEventListener('click', (e) => {
      if (groupTracks.length === 0) return;
      const playNext = e.shiftKey;
      this.audio.enqueue(groupTracks, { playNext });
      this.#showToast(
        playNext
          ? `queued ${discLabel} next (${groupTracks.length} track${groupTracks.length === 1 ? '' : 's'})`
          : `queued ${discLabel} (${groupTracks.length} track${groupTracks.length === 1 ? '' : 's'})`,
        'info'
      );
    });

    actions.append(playBtn, queueBtn);
    inner.append(info, actions);
    td.appendChild(inner);
    tr.appendChild(td);
    return tr;
  }

  #applyResolvedDiscArt(album, discArtResult) {
    if (!discArtResult?.hasDifferentArt) return;
    const discInfoMap = new Map((album.discs || []).map((d) => [d.disc, d]));
    const rows = this.dom.filesBody.querySelectorAll('tr.disc-sep-row[data-disc]');
    for (const row of rows) {
      const discNum = Number(row.dataset.disc);
      const artId = discArtResult.discArtByDisc.get(discNum) || album.coverArt || '';
      if (!artId) continue;
      const inner = row.querySelector('.disc-sep-inner');
      if (!inner || inner.querySelector('.disc-cover')) continue;
      const discInfo = discInfoMap.get(discNum);
      const discLabel = `disc ${discNum}`;
      const fullLabel = discInfo?.title ? `${discLabel} — ${discInfo.title}` : discLabel;
      inner.prepend(this.#createDiscCoverElement(artId, fullLabel));
      row.classList.add('has-art');
    }
  }

  #renderCurrentTable() {
    const snap = this.#tvSnapshotFocus('files');
    if (this.state.level === 'root') {
      this.#renderArtistsTable();
    } else if (this.state.level === 'artist') {
      this.#renderAlbumsTable();
    } else if (this.state.level === 'album') {
      this.#renderTracksTable();
    }
    this.#tvRestoreFocus(snap);
    if (this._tvNav) this._tvNav.refresh();
  }

  #renderTableHeader(level, columns) {
    const thead = this.dom.filesHead;
    thead.textContent = '';
    const tr = el('tr');
    const sortState = this.state.sort[level];

    for (const col of columns) {
      const th = el('th', col.className || '');
      th.appendChild(document.createTextNode(col.label));
      if (col.sortKey) {
        if (sortState.key === col.sortKey) {
          th.appendChild(el('span', 'sort-ind', sortState.dir === 1 ? '⌄' : '⌃'));
        }
        th.addEventListener('click', () => {
          if (sortState.key === col.sortKey) {
            sortState.dir *= -1;
          } else {
            sortState.key = col.sortKey;
            sortState.dir = 1;
          }
          this.#renderCurrentTable();
        });
        // Sorting is otherwise pointer-only; give the D-pad a way in.
        if (this.uiMode === 'tv') {
          th.tabIndex = 0;
          th.title = `sort by ${col.label}`;
        }
      }
      tr.appendChild(th);
    }
    thead.appendChild(tr);
  }

  #renderArtistsTable() {
    const showType = this.#optionalCols();
    const cols = [
      { label: 'c', className: 'cell-c' },
      { label: 'artist', sortKey: 'name' },
      { label: 'albums', sortKey: 'albumCount', className: 'num' },
    ];
    if (showType) cols.push({ label: 't', className: 'hide-sm' });
    this.#renderTableHeader('root', cols);

    const q = this.state.filter;
    let items = q
      ? this.state.artists.filter((a) => a.name.toLowerCase().includes(q))
      : this.state.artists.slice();

    const { key, dir } = this.state.sort.root;
    items.sort((a, b) => {
      if (key === 'albumCount') {
        return (a.albumCount - b.albumCount) * dir || a.name.localeCompare(b.name);
      }
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) * dir;
    });

    const tbody = this.dom.filesBody;
    tbody.textContent = '';
    const frag = document.createDocumentFragment();

    for (const artist of items) {
      const tr = el('tr');
      tr.dataset.artistId = artist.id;

      const tdC = el('td', 'cell-c cell-dir', 'dir');
      const tdName = el('td', 'cell-name');
      const btn = el('button', 'row-link', `${artist.name}/`);
      btn.type = 'button';
      btn.addEventListener('click', () => this.navigateToArtist(artist.id));
      tdName.appendChild(btn);

      const tdAlbums = el('td', 'cell-num cell-pink', String(artist.albumCount));

      tr.append(tdC, tdName, tdAlbums);
      if (showType) tr.appendChild(el('td', 'cell-muted hide-sm', 'artist'));
      frag.appendChild(tr);
    }

    tbody.appendChild(frag);
    this.#updateCounts(items.length, this.state.artists.length, 'artists');
  }

  #renderAlbumsTable() {
    const artist = this.state.currentArtist;
    if (!artist) return;

    const showType = this.#optionalCols();
    const cols = [
      { label: 'c', className: 'cell-c' },
      { label: 'album', sortKey: 'name' },
      { label: 'year', sortKey: 'year', className: 'num' },
      { label: 'tracks', sortKey: 'songCount', className: 'num' },
      { label: 'dur', sortKey: 'duration', className: 'num' },
    ];
    if (showType) cols.push({ label: 't', className: 'hide-sm' });
    this.#renderTableHeader('artist', cols);

    const q = this.state.filter;
    let items = q
      ? artist.albums.filter((alb) => alb.name.toLowerCase().includes(q))
      : artist.albums.slice();

    const { key, dir } = this.state.sort.artist;
    items.sort((a, b) => {
      if (key === 'year') {
        return ((a.year || 9999) - (b.year || 9999)) * dir || a.name.localeCompare(b.name);
      }
      if (key === 'songCount') {
        return (a.songCount - b.songCount) * dir || a.name.localeCompare(b.name);
      }
      if (key === 'duration') {
        return (a.duration - b.duration) * dir || a.name.localeCompare(b.name);
      }
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) * dir;
    });

    const tbody = this.dom.filesBody;
    tbody.textContent = '';
    const frag = document.createDocumentFragment();

    for (const alb of items) {
      const tr = el('tr');
      tr.dataset.albumId = alb.id;

      const tdC = el('td', 'cell-c cell-dir', 'dir');
      const tdName = el('td', 'cell-name');
      const btn = el('button', 'row-link');
      btn.type = 'button';

      if (alb.coverArt) {
        const img = el('img', 'inline-thumb');
        img.src = this.api.getCoverArtUrl(alb.coverArt, 300);
        img.alt = '';
        img.loading = 'lazy';
        btn.appendChild(img);
      }
      btn.appendChild(document.createTextNode(`${alb.name}/`));
      btn.addEventListener('click', () => this.navigateToAlbum(artist.id, alb.id));
      tdName.appendChild(btn);

      const tdYear = el('td', 'cell-num cell-cyan', alb.year ? String(alb.year) : '—');
      const tdTracks = el('td', 'cell-num cell-pink', String(alb.songCount));
      const tdDur = el('td', 'cell-num', formatDuration(alb.duration));

      tr.append(tdC, tdName, tdYear, tdTracks, tdDur);
      if (showType) tr.appendChild(el('td', 'cell-muted hide-sm', 'album'));
      frag.appendChild(tr);
    }

    tbody.appendChild(frag);
    const totalDur = items.reduce((acc, a) => acc + (a.duration || 0), 0);
    this.#updateCounts(items.length, artist.albums.length, 'albums', totalDur);
  }

  #renderTracksTable() {
    const album = this.state.currentAlbum;
    if (!album) return;

    const showExtra = this.#optionalCols();
    const cols = [
      { label: 'c', className: 'cell-c' },
      { label: 'q', className: 'cell-q-act' },
      { label: '#', sortKey: 'track', className: 'num' },
      { label: 'title', sortKey: 'title' },
      { label: 'dur', sortKey: 'duration', className: 'num' },
    ];
    if (showExtra) {
      cols.push(
        { label: 'fmt', sortKey: 'suffix', className: 'hide-sm' },
        { label: 'kbps', sortKey: 'bitRate', className: 'num hide-sm' },
        { label: 'size', sortKey: 'size', className: 'num hide-sm' }
      );
    }
    this.#renderTableHeader('album', cols);

    const q = this.state.filter;
    let items = q
      ? album.songs.filter(
          (s) =>
            s.title.toLowerCase().includes(q) ||
            (s.artist || '').toLowerCase().includes(q)
        )
      : album.songs.slice();

    const { key, dir } = this.state.sort.album;
    items.sort((a, b) => {
      if (key === 'track') {
        const dDiff = (a.discNumber - b.discNumber) * dir;
        if (dDiff !== 0) return dDiff;
        return ((a.track ?? 9999) - (b.track ?? 9999)) * dir;
      }
      if (key === 'duration') return (a.duration - b.duration) * dir;
      if (key === 'bitRate') return (a.bitRate - b.bitRate) * dir;
      if (key === 'size') return (a.size - b.size) * dir;
      if (key === 'suffix') return a.suffix.localeCompare(b.suffix) * dir;
      return a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }) * dir;
    });

    this.state.displayedTracks = items;

    const albumDiscCount = new Set(album.songs.map((s) => s.discNumber || 1)).size;
    const hasMultipleDiscs = albumDiscCount > 1;
    const groupByDisc = hasMultipleDiscs && key === 'track';
    const playingId = this.audio.currentTrack?.id || null;

    const tbody = this.dom.filesBody;
    tbody.textContent = '';
    const frag = document.createDocumentFragment();

    const buildTrackRow = (song, idx, showDiscPrefix) => {
      const isCurrent = song.id === playingId;
      const tr = el('tr', isCurrent ? 'playing-row' : '');
      tr.dataset.songId = song.id;

      const tdC = el('td', 'cell-c cell-play', isCurrent ? (this.audio.isPlaying ? '▶' : '⏸') : 'play');
      tdC.title = 'play track';
      tdC.addEventListener('click', () => {
        if (this._suppressNextTrackClick) {
          this._suppressNextTrackClick = false;
          return;
        }
        if (this.audio.currentTrack?.id === song.id) {
          this.audio.togglePlay();
        } else {
          this.audio.playTrack(song, this.state.displayedTracks, idx);
        }
      });

      const tdQ = el('td', 'cell-q-act');
      const qBtn = el('button', 'row-q-btn', '+q');
      qBtn.type = 'button';
      qBtn.title = 'append to queue (shift+click: play next)';
      qBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const playNext = e.shiftKey;
        this.audio.enqueue(song, { playNext });
        this.#showToast(
          playNext ? `queued next: ${song.title}` : `queued: ${song.title}`,
          'info'
        );
      });
      tdQ.appendChild(qBtn);

      const tdNum = el('td', 'cell-track-num', formatTrackNumber(song, showDiscPrefix));

      const tdTitle = el('td', 'cell-name');
      const titleBtn = el('button', 'row-link', song.title);
      titleBtn.type = 'button';
      titleBtn.addEventListener('click', () => {
        if (this._suppressNextTrackClick) {
          this._suppressNextTrackClick = false;
          return;
        }
        if (this.audio.currentTrack?.id === song.id) {
          this.audio.togglePlay();
        } else {
          this.audio.playTrack(song, this.state.displayedTracks, idx);
        }
      });
      tdTitle.appendChild(titleBtn);

      const tdDur = el('td', 'cell-num', formatDuration(song.duration));

      tr.append(tdC, tdQ, tdNum, tdTitle, tdDur);
      if (showExtra) {
        const tdFmt = el('td', 'cell-muted hide-sm');
        tdFmt.appendChild(el('span', 'fmt-badge', song.suffix || 'raw'));
        const tdBitrate = el(
          'td',
          'cell-num hide-sm',
          song.bitRate ? `${song.bitRate}k` : '—'
        );
        const tdSize = el('td', 'cell-num hide-sm', formatBytes(song.size).toLowerCase());
        tr.append(tdFmt, tdBitrate, tdSize);
      }
      return tr;
    };

    if (groupByDisc) {
      const groups = [];
      for (let i = 0; i < items.length; i++) {
        const song = items[i];
        const discNum = song.discNumber || 1;
        let group = groups[groups.length - 1];
        if (!group || group.disc !== discNum) {
          group = { disc: discNum, entries: [] };
          groups.push(group);
        }
        group.entries.push({ song, idx: i });
      }

      const discInfoMap = new Map((album.discs || []).map((d) => [d.disc, d]));
      const cachedArt = this._albumDiscArtCache.get(album.id) || null;
      const showDiscArt = Boolean(cachedArt && cachedArt.hasDifferentArt);

      groups.forEach((group, groupIdx) => {
        const discInfo = discInfoMap.get(group.disc);
        const discArtId =
          cachedArt?.discArtByDisc.get(group.disc) ||
          discInfo?.coverArt ||
          album.coverArt ||
          '';
        frag.appendChild(
          this.#buildDiscSeparatorRow(
            group,
            discInfo,
            discArtId,
            showDiscArt,
            groupIdx === 0,
            cols.length
          )
        );
        for (const { song, idx } of group.entries) {
          frag.appendChild(buildTrackRow(song, idx, false));
        }
      });

      tbody.appendChild(frag);

      if (!cachedArt) {
        const gen = ++this._discArtGen;
        this.#resolveAlbumDiscArt(album).then((result) => {
          if (
            gen !== this._discArtGen ||
            this.state.level !== 'album' ||
            this.state.currentAlbum?.id !== album.id
          ) {
            return;
          }
          this.#applyResolvedDiscArt(album, result);
        });
      }
    } else {
      items.forEach((song, idx) => {
        frag.appendChild(buildTrackRow(song, idx, hasMultipleDiscs));
      });
      tbody.appendChild(frag);
    }

    const totalDur = items.reduce((acc, s) => acc + (s.duration || 0), 0);
    this.#updateCounts(items.length, album.songs.length, 'tracks', totalDur);
  }

  #updateCounts(shown, total, noun, totalDur = 0) {
    const durSuffix = totalDur > 0 ? ` // ${formatDuration(totalDur)}` : '';
    const countText = shown === total
      ? `${total} ${noun}${durSuffix}`
      : `${shown} / ${total} ${noun}${durSuffix}`;

    this.dom.pathMeta.textContent = countText;
    this.dom.footerSummary.textContent = countText;
    this.dom.filterCount.textContent = this.state.filter ? `${shown} matched` : '';

    if (shown === 0 && total > 0 && this.state.filter) {
      this.#setBrowserStatus(`No ${noun} matching "${this.state.filter}".`);
    } else if (total === 0) {
      this.#setBrowserStatus(`No ${noun} found in this directory.`);
    } else {
      this.#setBrowserStatus('');
    }
  }

  #highlightPlayingRow() {
    if (this.state.level !== 'album') return;
    const playingId = this.audio.currentTrack?.id || null;
    const rows = this.dom.filesBody.querySelectorAll('tr[data-song-id]');
    for (const row of rows) {
      const isMatch = playingId && row.dataset.songId === playingId;
      row.classList.toggle('playing-row', Boolean(isMatch));
      const badge = row.querySelector('.cell-play');
      if (badge) {
        badge.textContent = isMatch ? (this.audio.isPlaying ? '▶' : '⏸') : 'play';
      }
    }
  }

  // =========================================================================
  // LYRICS PANE
  // =========================================================================

  #initLyricsPane() {
    let saved = null;
    try {
      saved = localStorage.getItem(LYRICS_OPEN_STORAGE_KEY);
    } catch {
      // ignore storage failures
    }
    if (saved === '0') this.state.lyricsOpen = false;
    else if (saved === '1') this.state.lyricsOpen = true;

    this.#applyLyricsVisibility({ persist: false });
    this.#renderLyricsMessage('play a track to load lyrics');

    // Keep the current line centered when the pane changes height (drawer,
    // collapsed player, TV scaling, window resize, show/hide).
    if (typeof ResizeObserver === 'function') {
      this._lyricsResizeObserver = new ResizeObserver(() => {
        this.#recenterActiveLyric();
      });
      this._lyricsResizeObserver.observe(this.dom.lyricsScroll);
    }
  }

  #initLyricsLowercase() {
    let saved = null;
    try {
      saved = localStorage.getItem(LYRICS_LOWERCASE_STORAGE_KEY);
    } catch {
      // ignore storage failures
    }
    if (saved === '0') this.state.lyricsLowercase = false;
    else if (saved === '1') this.state.lyricsLowercase = true;

    this.#applyLyricsLowercase();
  }

  #applyLyricsLowercase({ persist = false } = {}) {
    const on = this.state.lyricsLowercase !== false;
    this.dom.lyricsPane.classList.toggle('is-original-case', !on);

    const button = this.dom.cfgLyricsLowercase;
    if (button) {
      button.textContent = `lowercase lyrics: ${on ? 'on' : 'off'}`;
      button.classList.toggle('is-violet', on);
      button.setAttribute('aria-pressed', String(on));
    }

    if (persist) {
      try {
        localStorage.setItem(LYRICS_LOWERCASE_STORAGE_KEY, on ? '1' : '0');
      } catch {
        // ignore storage failures
      }
    }
  }

  #toggleLyricsLowercase() {
    this.state.lyricsLowercase = !this.state.lyricsLowercase;
    this.#applyLyricsLowercase({ persist: true });
  }

  #applyLyricsVisibility({ persist = true } = {}) {
    const open = Boolean(this.state.lyricsOpen);
    this.dom.lyricsPane.classList.toggle('hidden', !open);
    this.dom.opaLyr.classList.toggle('active', open);
    this.dom.opaLyr.setAttribute('aria-expanded', String(open));

    if (persist) {
      try {
        localStorage.setItem(LYRICS_OPEN_STORAGE_KEY, open ? '1' : '0');
      } catch {
        // ignore storage failures
      }
    }

    if (this._tvNav) this._tvNav.refresh();

    if (open) {
      requestAnimationFrame(() => {
        if (this.state.lyricsOpen) this.#recenterActiveLyric();
      });
    }
  }

  #toggleLyricsPane() {
    this.state.lyricsOpen = !this.state.lyricsOpen;
    this.#applyLyricsVisibility();
  }

  #hideLyricsPane({ focusToggle = false } = {}) {
    if (!this.state.lyricsOpen) return;
    const hadFocus = document.activeElement === this.dom.btnLyricsHide;
    this.state.lyricsOpen = false;
    this.#applyLyricsVisibility();
    if (focusToggle && hadFocus) this.dom.opaLyr.focus();
  }

  #renderLyricsMessage(message, kind = '') {
    this._lyrics = null;
    this._lyricEls = [];
    this._activeLyricIndex = -1;

    this.dom.lyricsLines.textContent = '';
    this.dom.lyricsLines.classList.add('hidden');
    this.dom.lyricsEmpty.textContent = message;
    this.dom.lyricsEmpty.classList.remove('hidden');
    this.dom.lyricsEmpty.classList.toggle('is-error', kind === 'error');
    this.dom.lyricsEmpty.classList.toggle('is-loading', kind === 'loading');
    this.dom.lyricsState.textContent = '';
    this.dom.lyricsState.classList.add('hidden');
    this.dom.lyricsPane.classList.remove('is-unsynced');
    this.dom.lyricsScroll.scrollTop = 0;
  }

  #loadLyricsForTrack(track) {
    this._lyricsGen += 1;
    const gen = this._lyricsGen;

    if (!track?.id) {
      this.#renderLyricsMessage('play a track to load lyrics');
      return;
    }

    this.#renderLyricsMessage('looking up lyrics...', 'loading');

    this.api
      .getLyricsBySongId(String(track.id))
      .then((lyrics) => {
        if (gen !== this._lyricsGen) return;
        if (!lyrics || !Array.isArray(lyrics.lines) || lyrics.lines.length === 0) {
          this.#renderLyricsMessage('no lyrics for this track');
          return;
        }
        this.#renderLyrics(lyrics);
      })
      .catch((err) => {
        if (gen !== this._lyricsGen) return;
        console.warn('emp: lyrics lookup failed', err);
        this.#renderLyricsMessage("couldn't load lyrics from the server", 'error');
      });
  }

  #renderLyrics(lyrics) {
    this._lyrics = lyrics;
    this._lyricEls = [];
    this._activeLyricIndex = -1;

    this.dom.lyricsEmpty.classList.add('hidden');
    this.dom.lyricsEmpty.classList.remove('is-error', 'is-loading');
    this.dom.lyricsEmpty.textContent = '';
    this.dom.lyricsPane.classList.toggle('is-unsynced', !lyrics.synced);
    this.dom.lyricsState.textContent = lyrics.synced ? 'synced' : 'unsynced';
    this.dom.lyricsState.classList.remove('hidden');

    this.dom.lyricsLines.textContent = '';
    const fragment = document.createDocumentFragment();
    lyrics.lines.forEach((line, index) => {
      const clickable = lyrics.synced && Boolean(line.text.trim());
      const node = el(clickable ? 'button' : 'p', 'lyric-line', line.text);
      if (clickable) {
        node.type = 'button';
        node.classList.add('is-clickable');
        node.addEventListener('click', () => this.#seekToLyricLine(index));
      }
      if (!line.text.trim()) node.classList.add('is-gap');
      node.dataset.lyricIndex = String(index);
      fragment.appendChild(node);
      this._lyricEls.push(node);
    });
    this.dom.lyricsLines.appendChild(fragment);
    this.dom.lyricsLines.classList.remove('hidden');

    this.dom.lyricsScroll.scrollTop = 0;
    this.#syncLyricsToTime(this.audio.getState().currentTime);
  }

  #seekToLyricLine(index) {
    const lyrics = this._lyrics;
    if (!lyrics?.synced) return;
    const line = lyrics.lines[index];
    if (!line || !Number.isFinite(line.startMs)) return;
    this.audio.seek(Math.max(0, line.startMs / 1000));
  }

  #syncLyricsToTime(currentTime) {
    const lyrics = this._lyrics;
    if (!lyrics?.synced) return;

    const index = pickActiveLyricIndex(lyrics, Number(currentTime) * 1000);
    if (index === this._activeLyricIndex) return;

    const previous = this._lyricEls[this._activeLyricIndex];
    if (previous) previous.classList.remove('is-active');

    this._activeLyricIndex = index;
    if (index < 0) return;

    const current = this._lyricEls[index];
    if (!current) return;
    current.classList.add('is-active');
    this.#centerLyricLine(current);
  }

  #centerLyricLine(line) {
    const scroller = this.dom.lyricsScroll;
    if (!line || !scroller) return;

    const viewportHeight = scroller.clientHeight;
    if (viewportHeight <= 0) return;

    const viewport = scroller.getBoundingClientRect();
    const rect = line.getBoundingClientRect();
    const target =
      scroller.scrollTop +
      (rect.top - viewport.top) -
      (viewportHeight - rect.height) / 2;
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const top = Math.min(maxTop, Math.max(0, target));

    // Jump directly instead of animating the scroll position.
    scroller.scrollTop = top;
  }

  #recenterActiveLyric() {
    if (!this._lyrics?.synced) return;
    const line = this._lyricEls[this._activeLyricIndex];
    if (line) this.#centerLyricLine(line);
  }

  // =========================================================================
  // PLAYER BAR UI
  // =========================================================================

  #updateNowPlayingMeta(track) {
    if (!track) return;
    const activeStream = this.audio.activeStreamInfo;
    const rawSuffix = track.suffix ? track.suffix.toLowerCase() : null;
    const isTranscoded = Boolean(activeStream && activeStream.formatId !== 'raw' && !activeStream.passthrough);
    let fmtLabel = rawSuffix;
    if (isTranscoded) {
      fmtLabel = rawSuffix ? `${rawSuffix} → ${activeStream.subsonicFormat}` : activeStream.subsonicFormat;
    }
    const displayBitrate = isTranscoded && activeStream.maxBitRate
      ? activeStream.maxBitRate
      : track.bitRate;
    const metaParts = [
      track.artist,
      track.album,
      fmtLabel,
      displayBitrate ? `${displayBitrate}k` : null,
    ].filter(Boolean);
    this.dom.npSub.textContent = metaParts.join(' · ');
  }

  #updateNowPlaying(track) {
    if (!track) {
      this.dom.npTitle.textContent = 'no track loaded';
      this.dom.npSub.textContent = 'select a track from an album to play';
      this.dom.npCover.classList.add('hidden');
      this.dom.npCover.removeAttribute('src');
      this.#updateSeekUI(0, 0, 0);
      return;
    }

    this.dom.npTitle.textContent = track.title;
    this.#updateNowPlayingMeta(track);

    if (track.coverArt) {
      this.dom.npCover.src = this.api.getCoverArtUrl(track.coverArt, 300);
      this.dom.npCover.alt = track.album || track.title;
      this.dom.npCover.classList.remove('hidden');
    } else {
      this.dom.npCover.classList.add('hidden');
      this.dom.npCover.removeAttribute('src');
    }

    this.#updateSeekUI(0, track.duration || 0, 0);
  }

  #updateVolumeUI(volume, muted) {
    const pct = Math.round((muted ? 0 : volume) * 100);
    this.dom.pvolFill.style.width = `${pct}%`;
    this.dom.pvolLabel.textContent = muted ? 'muted' : `vol ${pct}`;
    this.dom.pvol.setAttribute('aria-valuenow', String(pct));
  }

  #updateSeekUI(currentTime, duration, bufferedEnd) {
    const safeDur = duration > 0 ? duration : 0;
    const posPct = safeDur > 0 ? Math.min(100, (currentTime / safeDur) * 100) : 0;
    const bufPct = safeDur > 0 ? Math.min(100, (bufferedEnd / safeDur) * 100) : 0;

    this.dom.pbarPos.style.width = `${posPct}%`;
    this.dom.pbarBuf.style.width = `${bufPct}%`;
    this.dom.pbarCur.textContent = formatDuration(currentTime);
    this.dom.pbarDur.textContent = formatDuration(safeDur);
    this.dom.pbar.setAttribute('aria-valuenow', String(Math.round(posPct)));

    const roundedDur = Math.floor(safeDur);
    if (roundedDur !== this.state.lastDurationForTicks) {
      this.state.lastDurationForTicks = roundedDur;
      this.#renderMinuteTicks(safeDur);
    }
  }

  #renderMinuteTicks(duration) {
    const container = this.dom.pbarTicks;
    container.textContent = '';
    if (!duration || duration < 10) return;

    // Sharp ruler ticks: major minute marks + minor quarter-minute subdivisions
    const totalMinutes = Math.floor(duration / 60);
    const majorStepSec = totalMinutes > 20 ? 300 : totalMinutes > 10 ? 120 : 60;
    const minorStepSec = duration < 90 ? 10 : majorStepSec / 4;

    for (let t = minorStepSec; t < duration; t += minorStepSec) {
      const pct = (t / duration) * 100;
      if (pct < 2 || pct > 98) continue;
      const isMajor = Math.abs(t % majorStepSec) < 0.01 && t >= 60;
      const tick = el('div', `pbar-tick${isMajor ? ' is-major' : ''}`);
      tick.style.left = `${pct}%`;
      if (isMajor && pct > 4 && pct < 94) {
        tick.appendChild(el('span', '', String(Math.round(t / 60))));
      }
      container.appendChild(tick);
    }
  }

  // =========================================================================
  // TINY STEREO L/R PEAK METER
  // =========================================================================

  #initVuCanvas() {
    const canvas = this.dom.vuCanvas;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    // Derive the bitmap from the CSS box so the meter stays sharp when the
    // whole UI is rescaled (10-foot mode) instead of assuming 86x14.
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(40, Math.round(rect.width) || 86);
    const cssH = Math.max(10, Math.round(rect.height) || 14);
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this._vuCtx = ctx;
      this._vuW = cssW;
      this._vuH = cssH;
      this.#drawVuFrame(0, 0, 0, 0, false, false);
    }
  }

  #startVuMeter() {
    if (this._vuRaf || !this._vuCtx) return;
    const tick = () => {
      this._vuRaf = null;
      const { left, right, clipL, clipR } = this.audio.getStereoLevels();
      const s = this._vuState;

      // Fast attack, smooth ballistics decay
      s.l = left > s.l ? left : Math.max(0, s.l - 0.045);
      s.r = right > s.r ? right : Math.max(0, s.r - 0.045);
      s.holdL = s.l >= s.holdL ? s.l : Math.max(0, s.holdL - 0.012);
      s.holdR = s.r >= s.holdR ? s.r : Math.max(0, s.holdR - 0.012);

      this.#drawVuFrame(s.l, s.r, s.holdL, s.holdR, clipL, clipR);

      if (this.audio.isPlaying || s.l > 0.005 || s.r > 0.005 || s.holdL > 0.005 || s.holdR > 0.005) {
        this._vuRaf = requestAnimationFrame(tick);
      }
    };
    this._vuRaf = requestAnimationFrame(tick);
  }

  #drawVuFrame(l, r, holdL, holdR, clipL, clipR) {
    const ctx = this._vuCtx;
    if (!ctx) return;

    const w = this._vuW || 86;
    const h = this._vuH || 14;
    const isLight = document.documentElement.classList.contains('light');
    const bgWell = isLight ? '#ebe6f6' : '#181226';
    const cMint = isLight ? '#1e8c5a' : '#72cea1';
    const cViolet = isLight ? '#7445d9' : '#b48cff';
    const cPink = isLight ? '#d4358c' : '#ff7cc3';
    const cClip = isLight ? '#c92a4e' : '#ff6b8a';

    ctx.clearRect(0, 0, w, h);

    const drawBar = (y, level, hold, isClip) => {
      const barH = Math.max(3, Math.floor((h - 4) / 2));
      ctx.fillStyle = bgWell;
      ctx.fillRect(0, y, w, barH);

      // Segmented 2px LED blocks with 1px gap for crisp hardware look
      const segW = 3;
      const gap = 1;
      const stride = segW + gap;
      const totalSegs = Math.floor((w + gap) / stride);
      const litSegs = Math.round(level * totalSegs);

      for (let i = 0; i < litSegs; i++) {
        const frac = (i + 1) / totalSegs;
        if (frac > 0.92) ctx.fillStyle = cClip;
        else if (frac > 0.78) ctx.fillStyle = cPink;
        else if (frac > 0.52) ctx.fillStyle = cViolet;
        else ctx.fillStyle = cMint;
        ctx.fillRect(i * stride, y, segW, barH);
      }

      if (hold > 0.02) {
        const holdW = Math.max(2, Math.round(w * 0.023));
        const hx = Math.min(w - holdW, Math.max(0, Math.round(hold * (w - holdW))));
        ctx.fillStyle = isClip || hold > 0.92 ? cClip : cPink;
        ctx.fillRect(hx, y, holdW, barH);
      }
    };

    drawBar(1, l, holdL, clipL);
    drawBar(1 + Math.max(3, Math.floor((h - 4) / 2)) + 2, r, holdR, clipR);
  }
}
