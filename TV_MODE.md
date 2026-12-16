# emp // 10-foot (TV) mode

The same app, scaled and re-focused for a couch and a remote. Nothing is forked:
one DOM, one stylesheet, two presentation modes.

![10-foot layout at 1920x1080](references/tv-mode-1920x1080.png)

<sub>Rendered from the real stylesheet at 1920×1080, `?tv=1` (sample rows; column
pruning and the VU meter need the live app).</sub>

## Turning it on

| How | Effect |
| :--- | :--- |
| `?tv=1` | force 10-foot mode for this load (not persisted) |
| `?tv=0` | force desktop for this load |
| `[ cfg ] → ui → 10-foot (tv)` | persisted in `localStorage.emp_ui_mode_v1` |
| TV user agent / coarse pointer ≥1280×700 | auto-enabled on first load |
| `?scale=1.5` or `[ cfg ] → scale` | pin the UI scale (`auto` = 1.6× at 1080p) |

`scale` accepts `auto`, `1.25`, `1.5`, `1.6`, `1.75`, `2`. Anything else falls back
to `auto`.

Switching modes at runtime keeps the current route, re-renders the visible lists,
and moves focus into the list — no reload.

## Remote / keyboard map

| Input | Action |
| :--- | :--- |
| ◀ ▶ ▲ ▼ | move focus (geometric: nearest control in that direction) |
| OK / Enter / Space | select / play / toggle / open |
| Back / Esc / Backspace | close art → close drawer → up one folder |
| ⏯ / play-pause | play / pause |
| ⏭ / next, ⏮ / previous | skip |
| ⏹ / stop | pause |
| `q`, `s`, `r`, `e`, `m`, `t`, `y`, `/` | same shortcuts as desktop (queue, shuffle, repeat, eq, player bar, tree, lyrics, filter) |

`<select>` controls cycle with ◀ ▶ (or OK). Sliders use ◀ ▶ for their value;
▼ ▲ leaves the control. OK on the volume ruler mutes, OK on the seek ruler
toggles playback.

## What changes visually

- One scale knob (`--ui-scale`, 1.6× at 1080p, derived from the panel width, capped 1–2.4).
- TV-safe padding so overscan cannot crop the UI.
- Thicker structural hairlines (`--hairline: 2px`) and a brighter second/third text tier.
- Inset pink focus ring; whole-row highlight on tables and the tree.
- Scrollbars and the mouse cursor are hidden.
- Track format/kbps/size and the `t` type column are dropped while the effective
  width is below 1500px.
- The toolbar hint becomes a remote legend.

## Files involved

| File | Role |
| :--- | :--- |
| `index.html` | pre-paint boot script (mode + scale), `[ cfg ]` selects, `js/spatial.js` in the import map |
| `css/hotwire.css` | rem-based scale tokens, `html.tv` layer at the end of the file |
| `js/spatial.js` | geometry-driven D-pad focus engine (scopes, back stack helper) |
| `js/ui.js` | mode/scale application, key routing, focus capture/restore across re-renders |
| `scripts/verify-scale.mjs` | static audit: no raw `px` lengths outside the token block |
| `EMP_DESIGN_INSTRUCTIONS.md` §8 | the authoritative spec for future UI work |

## Testing without a TV

1. Desktop Chrome → DevTools device toolbar → 1920×1080, dpr 1 → open `?tv=1`.
2. Repeat at 3840×2160, dpr 2 (`?tv=1` should still land near 1.6× effective).
3. Run the whole app with the keyboard only: no mouse clicks.
4. `node scripts/verify-scale.mjs` for the CSS audit.

On the device itself, check: the player bar is fully visible, the track table
does not scroll sideways, the focus ring is always on screen, and Back never gets
stuck.

## Troubleshooting

- **Tiny text on a 4K panel** — `[ cfg ] → scale` → `200%`; `auto` derives from
  `innerWidth`, and some TVs report 1920 CSS px on a 4K panel.
- **Text clipped at the edges** — the panel has heavy overscan; the safe area is
  `--safe-x` / `--safe-y` in the `html.tv` block of `hotwire.css`.
- **Nothing focuses / remote does nothing** — the browser is probably older than
  Chromium 89 (no import maps) and the app never booted. Check the login screen
  renders at all.
- **Old TV, blank page** — same cause: import maps need Chromium 89+, private
  class methods need 84+. Tizen 7 / webOS 6 / Google TV are the practical floor.
- **Sticky hover highlight** — TV browsers should report `(hover: none)`; if a
  hybrid reports hover, that is the real pointer, not the remote.
