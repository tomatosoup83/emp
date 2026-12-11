/**
 * emp // spatial focus navigation for 10-foot (TV) mode
 *
 * Geometry-driven nearest-neighbour movement for D-pad / remote input. No
 * dependencies and no layout knowledge beyond "things in the direction I
 * pressed": candidates are scored by axis distance plus a weighted
 * perpendicular offset, with a strong preference for rows/columns that
 * overlap the current element's projection.
 *
 * The navigator is deliberately stateless about the app: it walks whatever is
 * focusable inside its root (or scope), so re-rendered tables, drawers and the
 * login form all work without per-view wiring.
 */

const FOCUSABLE = [
  'button',
  'a[href]',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  '[role="slider"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const DIRECTIONS = {
  ArrowUp: 'up',
  Up: 'up',
  ArrowDown: 'down',
  Down: 'down',
  ArrowLeft: 'left',
  Left: 'left',
  ArrowRight: 'right',
  Right: 'right',
};

const BACK_KEYS = new Set(['Escape', 'Esc', 'Backspace', 'BrowserBack', 'GoBack', 'Exit']);
const BACK_CODES = new Set([8, 27, 461, 10009]);

const ACTIVATE_KEYS = new Set(['Enter', 'NumpadEnter', 'Accept', 'AcceptButton', ' ']);
const ACTIVATE_CODES = new Set([13, 32]);

const TYPING_INPUT_TYPES = new Set([
  'text',
  'search',
  'url',
  'email',
  'password',
  'tel',
  'number',
]);

function isTypingTarget(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === 'TEXTAREA') return true;
  if (el.tagName === 'INPUT') return TYPING_INPUT_TYPES.has((el.type || 'text').toLowerCase());
  return false;
}

export class SpatialNav {
  /**
   * @param {object} opts
   * @param {Element} [opts.root] container to search (default: body)
   * @param {(el: Element) => boolean} [opts.onActivate] OK / Enter handler
   * @param {() => boolean} [opts.onBack] remote back handler
   */
  constructor({ root, onActivate, onBack } = {}) {
    this.root = root || document.body;
    this.onActivate = onActivate || null;
    this.onBack = onBack || null;
    this.scope = null;
    this._els = null;
  }

  /** Drop the cached focusable list (call after any render / resize). */
  refresh() {
    this._els = null;
    return this;
  }

  /**
   * Restrict navigation to one container or a set of containers (drawers,
   * lightbox). Passing null releases the restriction.
   */
  setScope(scope) {
    const list = (Array.isArray(scope) ? scope : [scope]).filter(Boolean);
    const changed =
      list.length !== (this.scope ? this.scope.length : 0) ||
      list.some((el, i) => el !== this.scope[i]);
    this.scope = list.length ? list : null;
    this.refresh();
    if (changed && this.scope) this.focusFirst();
    return this;
  }

  /** Programmatically focus an element and keep it visible. */
  focus(el) {
    if (!el || !el.isConnected) return false;
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus();
    }
    this.scrollIntoView(el);
    return document.activeElement === el;
  }

  /** Focus the first focusable element, optionally inside a container. */
  focusFirst(container = null) {
    const els = this.#elements();
    const target = container
      ? els.find((el) => el === container || container.contains(el))
      : els[0];
    return target ? this.focus(target) : false;
  }

  /** Move focus one step in a direction. Returns true when focus moved. */
  move(dir) {
    const els = this.#elements();
    if (!els.length) return false;

    const cur = document.activeElement;
    if (!cur || cur === document.body || !this.#inScope(cur) || !els.includes(cur)) {
      return this.focusFirst();
    }

    const curRect = cur.getBoundingClientRect();
    const curCX = curRect.left + curRect.width / 2;
    const curCY = curRect.top + curRect.height / 2;
    const vertical = dir === 'up' || dir === 'down';

    let best = null;
    let bestScore = Infinity;

    for (const el of els) {
      if (el === cur) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;

      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;

      let axis;
      let perp;
      let overlap;

      if (vertical) {
        const delta = cy - curCY;
        if (dir === 'up' ? delta > -4 : delta < 4) continue;
        axis = dir === 'up' ? curRect.top - r.bottom : r.top - curRect.bottom;
        perp = Math.abs(cx - curCX);
        overlap = r.left < curRect.right && r.right > curRect.left;
      } else {
        const delta = cx - curCX;
        if (dir === 'left' ? delta > -4 : delta < 4) continue;
        axis = dir === 'left' ? curRect.left - r.right : r.left - curRect.right;
        perp = Math.abs(cy - curCY);
        overlap = r.top < curRect.bottom && r.bottom > curRect.top;
      }

      // Allow a couple of pixels of geometric overlap (rounded borders).
      if (axis < -2) continue;

      const score = Math.max(0, axis) + perp * (overlap ? 1.3 : 3.4);
      if (score < bestScore - 0.01) {
        bestScore = score;
        best = el;
      }
    }

    if (!best) return false;
    this.focus(best);
    return true;
  }

  /**
   * Map a keyboard/remote event onto navigation. Returns true when the event
   * was consumed (the caller should preventDefault / stop handling).
   */
  handleKey(e) {
    if (!e || e.defaultPrevented) return false;
    const key = e.key || '';
    const code = e.keyCode || e.which || 0;
    const active = document.activeElement;

    if (isTypingTarget(active)) {
      // Typing owns every key except "back", which still unwinds the UI.
      if (BACK_KEYS.has(key) && key !== 'Backspace') {
        return this.onBack ? Boolean(this.onBack()) : false;
      }
      return false;
    }

    if (BACK_KEYS.has(key) || BACK_CODES.has(code)) {
      return this.onBack ? Boolean(this.onBack()) : false;
    }

    const dir = DIRECTIONS[key];
    if (dir) {
      if (this.#adjustControl(active, dir)) return true;
      return this.move(dir);
    }

    if (ACTIVATE_KEYS.has(key) || ACTIVATE_CODES.has(code)) {
      if (!active || active === document.body || !this.#inScope(active)) return false;
      return this.onActivate ? Boolean(this.onActivate(active)) : false;
    }

    return false;
  }

  /** Scroll only the nearest scroll containers, keeping sticky headers clear. */
  scrollIntoView(el) {
    let node = el.parentElement;
    while (node && node !== document.documentElement) {
      const cs = window.getComputedStyle(node);
      const canY =
        /(auto|scroll|overlay)/.test(cs.overflowY) && node.scrollHeight > node.clientHeight + 1;
      const canX =
        /(auto|scroll|overlay)/.test(cs.overflowX) && node.scrollWidth > node.clientWidth + 1;

      if (canY || canX) {
        const r = el.getBoundingClientRect();
        const sr = node.getBoundingClientRect();
        const pad = 4;
        if (canY) {
          const thead = node.querySelector('thead');
          const headH = thead ? thead.getBoundingClientRect().height : 0;
          const top = sr.top + Math.min(headH, sr.height * 0.5) + pad;
          const bottom = sr.bottom - pad;
          if (r.top < top) node.scrollTop -= top - r.top;
          else if (r.bottom > bottom) node.scrollTop += r.bottom - bottom;
        }
        if (canX) {
          if (r.left < sr.left + pad) node.scrollLeft -= sr.left + pad - r.left;
          else if (r.right > sr.right - pad) node.scrollLeft += r.right - (sr.right - pad);
        }
      }
      node = node.parentElement;
    }
  }

  #inScope(el) {
    if (!this.scope) return this.root.contains(el);
    return this.scope.some((root) => root && root.contains(el));
  }

  #elements() {
    if (this._els) return this._els;
    const roots = this.scope || [this.root];
    const seen = new Set();
    const out = [];
    for (const root of roots) {
      if (!root || !root.isConnected) continue;
      for (const el of root.querySelectorAll(FOCUSABLE)) {
        if (seen.has(el) || !this.#isFocusable(el)) continue;
        seen.add(el);
        out.push(el);
      }
    }
    this._els = out;
    return out;
  }

  #isFocusable(el) {
    if (el.disabled) return false;
    if (el.tabIndex < 0) return false;
    if (el.closest('.hidden') || el.closest('[aria-hidden="true"]')) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = window.getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  }

  /** <select> has no usable remote affordance: left/right cycle the value. */
  #adjustControl(el, dir) {
    if (!el || el.tagName !== 'SELECT') return false;
    if (dir !== 'left' && dir !== 'right') return false;
    const count = el.options.length;
    if (!count) return true;
    const next = Math.max(0, Math.min(count - 1, el.selectedIndex + (dir === 'right' ? 1 : -1)));
    if (next !== el.selectedIndex) {
      el.selectedIndex = next;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
  }
}
