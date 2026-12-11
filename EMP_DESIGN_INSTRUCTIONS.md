# EMP Design System — AI Agent Instructions

> **Purpose:** Use this document as the authoritative design specification when building web apps, PWAs, or desktop apps (Tauri/Electron) that share **emp**'s visual identity ("Hotwire" midnight-violet + Copyparty utility density + VCR OSD Mono retro HUD).
>
> **How to use:** Drop this file into any new repository (or include it in `AGENTS.md`, `CLAUDE.md`, or system prompts) and instruct the agent: *"Follow `EMP_DESIGN_INSTRUCTIONS.md` strictly for all UI, styling, typography, and layout decisions."*

---

## 1. Visual Philosophy (Non-Negotiable Rules)

Every interface built in the **emp** style combines three lineages:
1. **Hotwire Dark/Light Palette** — deep midnight-violet surfaces (never neutral pure black or cool gray) paired with neon pastel **pink** (`#ff7cc3`) and **lavender violet** (`#b48cff`).
2. **Copyparty Utility Density** — compact, keyboard-first, flat-bordered panes, bracketed lowercase toolbars, breadcrumb paths, collapsible trees, and zebra-striped data tables.
3. **VCR / Hardware Instrumentation** — crisp monospace pixel/HUD typography (`VCR OSD Mono`), zero rounded corners, `1px` architectural hairlines, ruler tick-mark bars, and segmented LED meters.

### Hard Constraints
- **ZERO border radius everywhere.** Enforce `border-radius: 0` globally (`*, *::before, *::after`). Never create pill buttons, rounded cards, circular avatars, or soft input fields.
- **ZERO glassmorphism, blur, or ambient elevation shadows.** Do not use `backdrop-filter: blur()`, glowing neon `text-shadow`, or floating card `box-shadow`. Express depth exclusively via stepped surface luminance (`--bg-input` → `--bg` → `--bg-panel` → `--bg-elev` → `--bg-active`) and crisp `1px` borders.
  - *Only permitted shadows:* sharp `inset` accent bars (e.g., `box-shadow: inset 3px 0 0 var(--pink)`, `box-shadow: inset 0 -2px 0 var(--pink)`) and a subtle shadow on a cursor-following drag ghost (`0 6px 18px rgba(0, 0, 0, 0.42)`).
- **NO synthetic bold.** `VCR OSD Mono` is a single-weight (`400`) retro bitmap-style typeface. Keep `font-weight: 400` everywhere. Establish hierarchy through color (`--fg` vs `--fg-muted` vs `--pink`/`--violet`), font size, borders, and surface contrast.
- **Lowercase UI chrome.** All labels, navigation tabs, buttons, table headers, badges, hints, and status copy MUST be lowercase (`text-transform: lowercase`). Preserve original casing **only** for user-supplied or domain data (e.g., filenames, titles, proper nouns).
- **Tight, utilitarian density.** Prefer `4px–12px` padding and compact `22px–30px` control heights over spacious marketing-site whitespace.

---

## 2. Color System & CSS Tokens

Always implement both themes via class toggles on `<html>`:
- Default: `<html lang="en" class="dark">` (**0 | hotwire dark**)
- Alternate: `<html lang="en" class="light">` (**1 | hotwire light**)

Persist theme selection in `localStorage` and update `<meta name="theme-color">` (dark: `#100c19`, light: `#f4f1fa`). For native wrappers (e.g., Tauri), set the initial window background color to `#100c19` (`Color(0x10, 0x0c, 0x19, 0xff)`) to eliminate white flash on launch.

### Canonical Token Sheet (Copy Verbatim)

```css
@font-face {
  font-family: "VCR OSD Mono";
  src: url("../fonts/VCR_OSD_MONO_1.001.ttf") format("truetype");
  font-weight: 400;
  font-style: normal;
  font-display: swap;
}

:root,
html.dark {
  --font-vcr: "VCR OSD Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;

  /* Surface elevation ladder (deepest -> brightest) */
  --bg-input: #0e0b17;      /* recessed wells, inputs, scroll tracks, nested containers, code */
  --bg: #100c19;            /* app canvas, odd table rows, native window background */
  --bg-panel: #140f1e;      /* panels, toolbars, drawers, sidebars, even table rows, buttons */
  --bg-elev: #1b1528;       /* hover states, active tabs, group separator rows */
  --bg-active: #231b36;     /* pressed states, active tree rows, violet toggles, ruler fill */
  --bg-pink-tint: #321d33;  /* primary active rows, pink CTA fill, selected leaf items, drop slots */

  /* Borders */
  --border-cell: #201833;   /* inner table cell / list item hairlines */
  --border: #2a2140;        /* default 1px structural borders */
  --border-hi: #463868;     /* hovered borders, media frames, docked bar edges, scrollbar thumbs */

  /* Foreground text */
  --fg: #ebe6f6;            /* primary lavender-tinted white */
  --fg-muted: #8f82b0;      /* secondary labels, inactive controls, metadata */
  --fg-dim: #5c5178;        /* hints, disabled text, delimiters, indices */

  /* Signature & semantic accents */
  --pink: #ff7cc3;          /* primary focus, active indicator, brand glyph, live readouts */
  --violet: #b48cff;        /* links, breadcrumbs, section titles, secondary toggles, accent-color */
  --accent-grad: linear-gradient(90deg, #b48cff 0%, #d285e6 50%, #ff7cc3 100%);
  --cyan: #66b3e4;          /* technical tags, format badges, code, status pills, info toasts */
  --mint: #72cea1;          /* healthy / low-range meter segments, positive indicators */
  --amber: #f5c84c;         /* warnings, override/bypass toggles, caution notes */
  --red: #ff6b8a;           /* errors, destructive alerts, peak clipping */

  /* Instrumentation & rulers */
  --bar-buf: #2a2140;
  --ruler-tick: rgba(235, 230, 246, 0.22);
  --ruler-tick-major: rgba(235, 230, 246, 0.52);
}

html.light {
  --font-vcr: "VCR OSD Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;

  --bg-input: #ffffff;
  --bg: #f4f1fa;
  --bg-panel: #ebe6f6;
  --bg-elev: #e2daf2;
  --bg-active: #d8cef0;
  --bg-pink-tint: #fae3f0;

  --border-cell: #dcd4ec;
  --border: #cfc5e3;
  --border-hi: #9e8ec0;

  --fg: #1b1429;
  --fg-muted: #675a85;
  --fg-dim: #968ab2;

  --pink: #d4358c;
  --violet: #7445d9;
  --accent-grad: linear-gradient(90deg, #7445d9 0%, #b43cb8 50%, #d4358c 100%);
  --cyan: #1c7bb8;
  --mint: #1e8c5a;
  --amber: #b87b00;
  --red: #c92a4e;

  --bar-buf: #d8cef0;
  --ruler-tick: rgba(27, 20, 41, 0.22);
  --ruler-tick-major: rgba(27, 20, 41, 0.55);
}
```

### Semantic Color Usage Guide

| Token | When to Use |
| :--- | :--- |
| `--pink` + `--bg-pink-tint` | Current active/playing item, primary CTA button, active tab underline, input `:focus` border, live numeric values (`.dsp-val`), brand glyph, count badges, drop zone highlight. |
| `--violet` + `--bg-active` | Hyperlinks, breadcrumb segments, modular box titles, secondary mode toggles (e.g., shuffle/filter on), detail-strip left accent (`border-left: 2px solid var(--violet)`), checkbox/range `accent-color`, scrollbar thumb hover. |
| `--accent-grad` | **Sparingly** — only for signature horizontal dividers (`.login-rule`, `2px` tall) and primary progress/seek bar fills. Never use as a full-panel background or button fill. |
| `--cyan` | Machine/technical data: inline `<code>`, format/type badges (`.fmt-badge`), status pills, info toasts, `"next"` tags. |
| `--mint` | Nominal/safe meter range (0–52%) or success states. |
| `--amber` | Warning notes, active bypass/override switches. |
| `--red` | Inline `.error-box` (`border: 1px solid var(--red); background: rgba(255, 107, 138, 0.1)`), error toasts, clipping LEDs (>92%). |

---

## 3. Typography & Microcopy

### Font Loading & Base Reset
Bundle `VCR_OSD_MONO_1.001.ttf` in `fonts/` whenever possible. If the font file is unavailable in a new project, keep `"VCR OSD Mono"` first in `--font-vcr` so it degrades cleanly to system monospace (`ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`).

```css
*,
*::before,
*::after {
  box-sizing: border-box;
  border-radius: 0;
}

html,
body {
  margin: 0;
  padding: 0;
  height: 100%;
  overflow: hidden;
  background: var(--bg);
  color: var(--fg);
  font-family: var(--font-vcr);
  font-size: 13px;
  line-height: 1.4;
  letter-spacing: 0.01em;
  -webkit-font-smoothing: antialiased;
}
```

### Type Scale

| Size | Role |
| :--- | :--- |
| `20px` | Primary modal/auth view heading (`.login-title`) |
| `16px` | Entity / detail header title (`.album-title`) |
| `15px` | Brand mark (`letter-spacing: 0.03em`) |
| `13px` | Base body, inputs, breadcrumbs, primary list/row titles |
| `12px` | Standard buttons, toolbar tabs, drawer labels, tree items, table numeric values, badges, toasts |
| `11px` | Table column headers (`thead th`), top utility strip, metadata, compact buttons, hints, footers, status pills |
| `10px` | Micro tags (`.q-next-badge`), dense telemetry/rack labels |
| `8px–9px` | Ruler tick markers, miniature channel labels (`l` / `r`) |

- Always apply `font-variant-numeric: tabular-nums` to timers, counters, percentages, file sizes, and numeric table columns.

### Microcopy & Glyph Vocabulary
Write copy like a fast, minimalist terminal/audio utility:
- **Brand prefix:** `˖˚⊹` colored in `--pink` (`.brand-glyph`), followed by lowercase app name (`˖˚⊹ emp`).
- **Namespace headings:** use `//` (`emp // login`, `emp // connecting...`).
- **Bracketed toolbar tabs:** `[ / ]`, `[ q ]`, `[ eq ]`, `[ cfg ]`.
- **Key-value toggles:** `shf: off`, `rpt: all`, `theme: hotwire dark`, `bypass: off`.
- **Delimiters:** middle dot `·` for inline utility links and keyboard shortcut legends (`space: play · /: find · t: tree`); vertical pipe `|` for settings rows.
- **Hierarchy & action symbols:**
  - Containers/folders: trailing slash (`folder/`)
  - Tree expand/collapse: `+` / `−` inside a `16×16px` bordered square (`.tree-exp`)
  - Tree child connector: `├` in `--fg-dim`
  - Sort indicators: `⌄` (asc) / `⌃` (desc) in `--pink`
  - Compact action prefixes: `▶`, `+`, `↑`, `–`, `▲`, `+q`

---

## 4. Application Shell & Layout Architecture

Build apps as a **locked full-viewport shell** (`height: 100dvh; overflow: hidden; display: flex; flex-direction: column; padding: 6px 12px`) with **independent scrollable panes** rather than a single scrolling document.

```
┌──────────────────────────────────────────────────────────────────────┐
│ ˖˚⊹ appname                          info · user · sync · logout    │ ← #topstrip (optional collapsible details strip below)
├──────┬──────┬──────┬──────┬──────────────────────────────────────────┤
│[ / ] │[ q ] │[ eq ]│[ cfg]│          space: play · /: find · t: tree │ ← #ops (30px tall flat bar)
├══════════════════════════════════════════════════════════════════════┤ ← .op-drawer (border-top: 1px solid var(--pink), margin-top: -1px)
│  (collapsible drawer panels with modular --bg-input .dsp-box cards)  │
└──────────────────────────────────────────────────────────────────────┘
┌──────────────────────────────┐                                         ← #path-wrap (margin: 8px 0)
│ tree │ /  root  /  section   │                        42 items · 1.2g
└──────────────────────────────┘
┌──────────────────┐ ┌─────────────────────────────────────────────────┐ ← #workspace (flex: 1; min-height: 0; gap: 10px)
│ root loc –    42 │ │ [optional detail strip: border-left 2px violet] │
├──────────────────┤ ├─────────────────────────────────────────────────┤
│ [+] item-a/    3 │ │ col-a   col-b ⌄                      col-c      │ ← sticky thead (--bg-panel)
│ [−] item-b/    2 │ │ zebra-striped sortable table (--bg / --bg-panel)│
│   ├ child/  2024 │ │ ▌active row (--bg-pink-tint + 3px inset pink)   │ ← independent scroll (.files-wrap)
│                  │ │                                                 │
└──────────────────┘ ├─────────────────────────────────────────────────┘
                     │ summary text                           up · root│ ← .browser-footer
┌──────────────────────────────────────────────────────────────────────┐
│ [⏮][▶][⏭][shf][rpt]  [art] title / sub   [vu meter] [vol 80]   [–] │ ← fixed bottom bar (border-top: 1px solid var(--border-hi))
│ 0:42 [████████████████████|───────────────|───────────────]     3:21 │
└──────────────────────────────────────────────────────────────────────┘
```

### Standalone Auth / Dialog Card (`.login-box`)
- Full-height flex column with a `1px solid var(--border)` topbar (brand left, theme switcher button right).
- Centered box: `max-width: 480px; margin: 48px auto; background: var(--bg-panel); border: 1px solid var(--border); border-top: 2px solid var(--pink); padding: 20px 22px 22px;`.
- Directly under the subtitle (`color: var(--pink)`), place a `2px` high horizontal rule: `height: 2px; background: var(--accent-grad); margin: 0 0 16px;`.

---

## 5. Core Component Recipes

### 5.1 Buttons & Segmented Controls
```css
/* Standard flat button */
.hw-btn {
  background: var(--bg-panel);
  color: var(--fg-muted);
  border: 1px solid var(--border);
  padding: 4px 10px;
  font: inherit;
  font-size: 12px;
  text-transform: lowercase;
  cursor: pointer;
  white-space: nowrap;
}
.hw-btn:hover {
  background: var(--bg-elev);
  border-color: var(--border-hi);
  color: var(--fg);
}
.hw-btn:active { background: var(--bg-active); }

/* Primary / active pink button */
.hw-btn-pink,
.hw-btn.is-pink {
  background: var(--bg-pink-tint);
  border-color: var(--pink);
  color: var(--fg); /* or var(--pink) for toggled state */
}
.hw-btn-pink:hover { color: var(--pink); }

/* Secondary active violet toggle */
.hw-btn.is-violet {
  background: var(--bg-active);
  border-color: var(--violet);
  color: var(--violet);
}

/* Warning / bypass toggle */
.hw-btn.is-amber {
  background: var(--bg-active);
  border-color: var(--amber);
  color: var(--amber);
}

/* Borderless inline link button */
.link-btn {
  background: none;
  border: none;
  padding: 0;
  color: var(--fg-muted);
  font: inherit;
  text-transform: lowercase;
  cursor: pointer;
}
.link-btn:hover { color: var(--pink); text-decoration: underline; }
.link-btn:disabled { color: var(--fg-dim); cursor: default; text-decoration: none; }
```
- **Segmented groups:** place `.hw-btn` siblings in `display: inline-flex; gap: 0` with `margin-left: -1px` on non-first buttons so shared borders collapse to `1px`. Give `.active` `z-index: 1; background: var(--bg-pink-tint); border-color: var(--pink); color: var(--fg);`.

### 5.2 Toolbar Tabs & Attached Drawer
- Toolbar container: `background: var(--bg-panel); border: 1px solid var(--border); display: flex; align-items: stretch;`.
- Tabs (`.op-btn`): `height: 30px; padding: 0 12px; background: transparent; border: none; border-right: 1px solid var(--border); color: var(--fg-muted);`.
- Active tab: `background: var(--bg-elev); color: var(--fg); box-shadow: inset 0 -2px 0 var(--pink);`.
- Drawer (`.op-drawer`): sits flush underneath with `margin-top: -1px; background: var(--bg-panel); border: 1px solid var(--border); border-top: 1px solid var(--pink); padding: 10px 12px;`.
- Inside drawers, group controls into modular `.dsp-box` wells: `background: var(--bg-input); border: 1px solid var(--border); padding: 8px 10px;`, with box titles in `--violet` (`12px`) and live parameter readouts in `--pink` (`11px`, right-aligned, `tabular-nums`).

### 5.3 Inputs, Selects & Native Controls
- Text inputs & `<select>`: `background: var(--bg-input); color: var(--fg); border: 1px solid var(--border); padding: 5px 8px` (or `7px 9px` in forms).
- Focus state: `outline: none; border-color: var(--pink);` — crisp border swap, never a soft glow or browser default outline.
- Checkboxes & `<input type="range">`: set `accent-color: var(--violet)`.
- Inline `<code>` and technical badges (`.fmt-badge`, `.dsp-status-pill`): `background: var(--bg-input); border: 1px solid var(--border); color: var(--cyan); padding: 0 5px; font-size: 11px;`.

### 5.4 Data Tables & Lists
- Container (`.files-wrap`): `border: 1px solid var(--border); background: var(--bg); overflow: auto; scrollbar-gutter: stable;`.
- Sticky `<thead> th`: `background: var(--bg-panel); color: var(--fg-muted); font-weight: 400; font-size: 11px; text-transform: lowercase; padding: 6px 8px; border-bottom: 1px solid var(--border); border-right: 1px solid var(--border-cell); box-shadow: inset 0 -1px 0 var(--border);`.
- Zebra rows: odd `var(--bg)`, even `var(--bg-panel)`, hover `var(--bg-elev)`. Cell padding `5px 8px`, `border-right: 1px solid var(--border-cell)` (`none` on last child), `border-bottom: 1px solid var(--border-cell)`.
- Active / selected / playing row:
  ```css
  tr.is-active {
    background: var(--bg-pink-tint) !important;
    box-shadow: inset 3px 0 0 var(--pink);
  }
  ```
- Group / section divider row: `background: var(--bg-elev); border-top: 2px solid var(--border-hi); border-bottom: 1px solid var(--border-hi); box-shadow: inset 2px 0 0 var(--violet);`.

### 5.5 Sharp Ruler Bars (Progress, Seek, Volume)
Replace generic rounded sliders with sharp hardware ruler bars for prominent controls:
- Track: `position: relative; height: 20px–22px; background: var(--bg-input); border: 1px solid var(--border); overflow: hidden;` (hover `border-color: var(--border-hi)`).
- Primary progress fill: `background: var(--accent-grad); opacity: 0.88; border-right: 2px solid var(--pink);`.
- Secondary/buffer fill behind progress: `background: var(--bar-buf)`.
- Level/volume ruler fill: `background: var(--bg-active); border-right: 2px solid var(--violet);` with centered `11px` label text (`vol 80`) above it.
- Ruler ticks overlay: `1px` vertical lines pinned to bottom (`height: 5px; background: var(--ruler-tick)` for minor subdivisions; `height: 100%; background: var(--ruler-tick-major)` with `9px` numeric labels for major ticks).

### 5.6 Canvas / Telemetry Meters
When drawing real-time meters, sparklines, or graphs on `<canvas>`:
- Scale by `Math.min(window.devicePixelRatio || 1, 2)` and render **sharp pixel-aligned rectangles** (e.g., `3px` segments with `1px` gaps — no blur or soft gradients).
- Read active theme via `document.documentElement.classList.contains('light')`:
  - **Well background:** dark `#181226` / light `#ebe6f6`
  - **Segmented threshold colors:**
    - `0%–52%`: `--mint` (`#72cea1` / `#1e8c5a`)
    - `52%–78%`: `--violet` (`#b48cff` / `#7445d9`)
    - `78%–92%`: `--pink` (`#ff7cc3` / `#d4358c`)
    - `>92%` (clip/critical): `--red` (`#ff6b8a` / `#c92a4e`)
  - **Peak-hold marker:** `2px` crisp block in `--pink` (switches to `--red` on clip).

### 5.7 Custom Flat Scrollbars
Apply to every independently scrolling pane:
```css
.scroll-pane {
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  scrollbar-width: thin;
  scrollbar-color: var(--border-hi) var(--bg-input);
}
.scroll-pane::-webkit-scrollbar { width: 9px; height: 9px; }
.scroll-pane::-webkit-scrollbar-track {
  background: var(--bg-input);
  border-left: 1px solid var(--border);
}
.scroll-pane::-webkit-scrollbar-thumb {
  background: var(--border-hi);
  border: 1px solid var(--bg-input);
}
.scroll-pane::-webkit-scrollbar-thumb:hover { background: var(--violet); }
.scroll-pane::-webkit-scrollbar-corner { background: var(--bg-input); }
```

### 5.8 Toasts, Errors, Drag-and-Drop & Lightbox
- **Toast:** fixed bottom-center, `background: var(--bg-panel); border: 1px solid var(--red); color: var(--red); padding: 7px 14px; font-size: 12px;`. Info variant swaps both border and text to `var(--cyan)`.
- **Inline error box:** `border: 1px solid var(--red); background: rgba(255, 107, 138, 0.1); color: var(--red); padding: 8px 10px;`.
- **Drag-and-drop:**
  - Dragged source row: `opacity: 0.48; outline: 1px dashed var(--violet);`
  - Empty drop slot: `border: 1px dashed var(--pink); background: var(--bg-pink-tint); box-shadow: inset 3px 0 0 var(--pink);`
  - Floating drag ghost: `background: var(--bg-active); border: 1px solid var(--pink); box-shadow: 0 6px 18px rgba(0, 0, 0, 0.42);`
- **Media lightbox / modal scrim:** `background: rgba(14, 11, 23, 0.88)` with `1px solid var(--pink)` around the framed content.

### 5.9 App Icon & Branding
- Background: flat `--bg` (`#100c19`).
- Foreground: simple geometric pixel/line-art emblem centered in `--pink` (`#ff7cc3`) — e.g., `emp`'s 3-part sparkle glyph (`˖˚⊹` rendered as a small `+`, hollow `○`, and segmented crosshair `+`). No gradients, bevels, or drop shadows.

---

## 6. Interaction, Keyboard & Responsive Conventions

- **Keyboard-first UX:** Provide single-key shortcuts for primary views and actions when focus is not in an input/textarea/select (e.g., `/` for filter/search, `t` to toggle sidebar tree, `esc` to close drawers/modals), and document them in a dim right-aligned `#ops-hint` strip inside the toolbar.
- **Instant feedback:** Prefer immediate state swaps (border/background color changes) over sluggish 300ms spring/bounce transitions.
- **Responsive breakpoints:**
  - `<= 860px`: collapse multi-column control/DSP grids to `grid-template-columns: 1fr`.
  - `<= 760px`: hide `#ops-hint`, secondary telemetry widgets, and `.hide-sm` table columns; stack `#workspace` vertically (`flex-direction: column`) with the sidebar constrained to `width: 100%; max-width: none; max-height: 32vh;`.

---

## 7. Quick Verification Checklist for AI Agents

Before finishing any UI implementation, verify every item:
- [ ] `border-radius: 0` is enforced globally — zero rounded corners anywhere.
- [ ] Both `html.dark` (Hotwire Dark) and `html.light` (Hotwire Light) work cleanly using CSS custom properties (no hardcoded light/dark colors outside canvas theme checks).
- [ ] `VCR OSD Mono` is loaded with monospace fallback and `font-weight: 400` everywhere.
- [ ] All UI chrome (buttons, tabs, headers, labels, hints, badges) is lowercase; user/domain content keeps original casing.
- [ ] Surfaces follow the stepped midnight-violet ladder (`#0e0b17` → `#100c19` → `#140f1e` → `#1b1528` → `#231b36`) with `1px` borders — no glassmorphism, blur, or soft card drop shadows.
- [ ] Active/selected states use `--pink` + `--bg-pink-tint` + `inset` 2px/3px accent bars; links and section headers use `--violet`; technical metadata/badges use `--cyan`.
- [ ] Scrollable panes have independent scroll containers with custom flat `9px` scrollbars.
- [ ] Numeric readouts and columns use `font-variant-numeric: tabular-nums`.
- [ ] Every length is written in `rem` (TV mode is a pure scale of the same sheet); structural borders use `var(--hairline)`, never a literal `1px`.
- [ ] If the interface runs on a TV, §8 is satisfied (focus ring, D-pad paths, safe area, scale).

---

## 8. 10-Foot / TV Mode (`html.tv`)

The desktop layout is the source of truth. 10-foot mode is a **presentation layer on the same DOM and the same component recipes**: it scales the shell up, widens the safe area, and makes every control reachable with a D-pad remote. It never forks markup and never introduces a second navigation paradigm.

### 8.1 Activation

Priority order:
1. `?tv=1` / `?tv=0` query parameter — explicit override, wins over everything.
2. `localStorage.emp_ui_mode_v1` (`"tv"` | `"desktop"`), written by `[ cfg ] → ui`.
3. Auto-detect: TV user agent (`Tizen`, `Web0S`, `webOS`, `Android TV`, `BRAVIA`, `AFT*`, `HbbTV`, `Roku`, `VIDAA`, `Hisense`, `AppleTV`) or a coarse pointer on a ≥1280×700 viewport.
4. Otherwise desktop.

The class **and** the scale are applied by a small inline script in `<head>` before the stylesheet loads, so a TV never paints the desktop layout first. `html.tv` coexists with `html.dark` / `html.light` and must never replace them.

### 8.2 Scaling model

- Every length in `hotwire.css` is in `rem` and the root font-size is the single knob:
  `html { font-size: calc(13px * var(--ui-scale, 1)) }`.
- Desktop: `--ui-scale: 1`. TV `auto`: `1.6 × innerWidth / 1920`, clamped to `1 – 2.4`, with a floor that keeps the effective layout width ≥1000px (some TVs report a tiny CSS viewport at dpr 2).
- Users can pin `125 / 150 / 160 / 175 / 200%` in `[ cfg ] → scale` (`localStorage.emp_ui_scale_v1`).
- **Never** implement TV scaling with `transform: scale()` or `zoom` — text and hairlines must stay pixel-crisp and `position: fixed` must keep working.

### 8.3 Tokens

```css
:root { --ui-scale: 1; --hairline: 1px; }

html.tv {
  --hairline: 2px;
  --safe-x: 2.15385rem; /* 28px at the 13px base */
  --safe-y: 1.07692rem; /* 14px at the 13px base */
}
```

- **Hairlines:** `--hairline` is `1px` on desktop and `2px` on TV (a 1px line is invisible from 3m). Use `var(--hairline)` for structural borders and `calc(var(--hairline) * 2)` for accent borders.
- **Safe area:** `html.tv .app-view` pads with `--safe-x` / `--safe-y` so overscan cropping never eats UI.
- **Contrast:** TV mode lifts `--fg-muted` and `--fg-dim` one step for distance legibility. Hue stays inside the midnight-violet family; nothing else about the palette changes.

### 8.4 Density at 1.6× (1080p reference)

| Element | Desktop | TV |
| :--- | :--- | :--- |
| base text | `13px` | `20.8px` |
| list row height | ~`26px` | ~`42px` |
| control height | `22–30px` | `35–48px` |
| album art | `72px` | `115px` |
| effective layout width | `1920` | `1200` |

When the effective width is below `1500px`, TV mode renders **without** the optional metadata columns (`.hide-sm`: track format/kbps/size, and the `t` type column on artists/albums). Title + artist + duration is what reads from a couch; the rest lives one OK-press away on the album screen.

### 8.5 Focus & remote

- Focus ring is **inset** so scroll containers never clip it:
  `html.tv :focus { outline: 0.15385rem solid var(--pink); outline-offset: -0.15385rem; }`
- Auto rows and tree rows highlight the whole line via `:focus-within` plus the standard `3px` pink inset bar; the inner link/button does not double-ring.
- Focus lands on real buttons (`.row-link`, `.row-q-btn`, `.tree-exp`); TV tree rows additionally get `tabindex="0"`.
- Pointer-only affordances are not allowed: anything a mouse can do must have a D-pad path (queue reorder already ships `↑` / `↓` buttons).
- Key map:
  | Input | Action |
  | :--- | :--- |
  | ◀ ▶ ▲ ▼ | spatial focus move (geometry, nearest candidate in that direction) |
  | OK / Enter / Space | activate focused control |
  | Back (`Esc`, `Backspace`, keyCode `461` webOS, `10009` Tizen) | close lightbox → close drawer → up one level |
  | Media `179/415/10252` | play / pause |
  | Media `176/417`, `177/412` | next, previous |
  | Media `178/413` | stop |
- `<select>` cycles options with ◀ ▶ **and** OK (native popups are not reliable on TV browsers); range inputs keep ◀ ▶ for the value and use ▼ ▲ to leave the control.
- Back must always unwind in the same order so the remote never dead-ends.

### 8.6 Rules for new components

- Write every length in `rem`. `node scripts/verify-scale.mjs` fails the build on stray `px`.
- Borders: `var(--hairline)`; accent borders `calc(var(--hairline) * 2)`.
- Any new scroll container needs `overflow: auto|scroll` on the scrolling ancestor — `js/spatial.js` relies on it to keep the focused element visible under sticky headers.
- Any new interactive element must be a native `<button>` (or expose `click()`), because OK dispatches a click.
- Tooltips (`title=`) are decorative only at 10 feet: labels and hints must carry the meaning.
- Re-renders that replace focused nodes must restore focus by a stable id (see `#tvSnapshotFocus` / `#tvRestoreFocus` in `js/ui.js`).

### 8.7 Verification

- [ ] `node scripts/verify-scale.mjs` passes (no raw `px` outside the token block).
- [ ] 1920×1080 @ dpr 1 and 3840×2160 @ dpr 2: player bar never clipped, track table never scrolls horizontally, focus ring always visible.
- [ ] Keyboard-only pass on desktop emulation: toolbar → path → tree → table → player; open/close each drawer; lightbox; one level up and back down; queue reorder; login form.
- [ ] Mode switch at runtime (`[ cfg ] → ui`) keeps the current route and restores focus without a reload.
- [ ] Desktop at `--ui-scale: 1` remains pixel-identical to the pre-rem baseline.
