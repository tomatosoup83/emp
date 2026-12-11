#!/usr/bin/env node
/**
 * Static audit for the rem-based scale system.
 *
 * Every length in css/hotwire.css is expressed in rem so one root font-size can
 * rescale the whole UI (see EMP_DESIGN_INSTRUCTIONS.md §8). The only literal px
 * allowed are the scale tokens themselves.
 *
 *   node scripts/verify-scale.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cssPath = path.join(rootDir, 'css', 'hotwire.css');

// Lines that are allowed to contain a px literal.
const ALLOWED_PX = [
  /^\s*--hairline:\s*\d+(?:\.\d+)?px;\s*$/,
  /^\s*font-size:\s*calc\(13px \* var\(--ui-scale,\s*1\)\);\s*$/,
];

const REQUIRED = [
  { name: 'scale tokens', re: /:root\s*\{[^}]*--ui-scale:\s*1;[^}]*--hairline:\s*1px;/ },
  { name: 'root font-size knob', re: /html\s*\{\s*font-size:\s*calc\(13px \* var\(--ui-scale,\s*1\)\);\s*\}/ },
  { name: 'rem body size', re: /body\s*\{\s*font-size:\s*1rem;\s*\}/ },
  { name: '10-foot layer', re: /html\.tv\s*\{/ },
];

const css = fs.readFileSync(cssPath, 'utf8');
const errors = [];
const warnings = [];

for (const rule of REQUIRED) {
  if (!rule.re.test(css)) errors.push(`missing: ${rule.name}`);
}

const lines = css.split('\n');
lines.forEach((line, index) => {
  // Inline comments may mention px for documentation purposes.
  const code = line.replace(/\/\*.*?\*\//g, '');
  if (!/\d(?:\.\d+)?px/.test(code)) return;
  if (ALLOWED_PX.some((re) => re.test(line))) return;
  errors.push(`line ${index + 1}: raw px length → ${line.trim()}`);
});

// rem values must be sane numbers (guards against accidental "1.5remrem").
for (const match of css.matchAll(/(-?\d*\.?\d+)rem/g)) {
  const value = Number.parseFloat(match[1]);
  if (!Number.isFinite(value)) errors.push(`bad rem value: ${match[0]}`);
  if (Math.abs(value) > 200) warnings.push(`suspicious rem value: ${match[0]}`);
}

// The root font-size is the single scale knob. Any other rule that targets the
// root element with a font-size would clobber it — and `1rem` on the root
// resolves against the initial 16px, not against itself.
for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
  const selectors = match[1].split(',').map((s) => s.trim());
  if (!selectors.includes('html')) continue;
  const fontSize = /font-size:\s*([^;]+);/.exec(match[2]);
  if (!fontSize) continue;
  if (fontSize[1].trim() !== 'calc(13px * var(--ui-scale, 1))') {
    errors.push(`root font-size clobbered by "${match[1].trim()}": ${fontSize[1].trim()}`);
  }
}

// Media queries scale with the root font-size, so they must be in rem too.
for (const match of css.matchAll(/@media[^{]*\{/g)) {
  if (/\dpx/.test(match[0])) errors.push(`media query in px: ${match[0].trim()}`);
}

const pxCount = (css.match(/\d(?:\.\d+)?px/g) || []).length;
const remCount = (css.match(/-?\d*\.?\d+rem/g) || []).length;
const hairlineCount = (css.match(/var\(--hairline\)/g) || []).length;

console.log(`css/hotwire.css — ${lines.length} lines`);
console.log(`  rem lengths: ${remCount}`);
console.log(`  px literals: ${pxCount} (all in tokens)`);
console.log(`  var(--hairline) uses: ${hairlineCount}`);

for (const warning of warnings) console.warn(`warn: ${warning}`);

if (errors.length) {
  console.error(`\nFAILED (${errors.length}):`);
  for (const error of errors) console.error(`  ${error}`);
  process.exit(1);
}

console.log('\nscale audit: ok');
