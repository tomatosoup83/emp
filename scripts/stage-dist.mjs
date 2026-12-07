#!/usr/bin/env node
/**
 * Copies only the static web frontend assets into ./dist so Tauri bundles
 * a minimal, clean payload without src-tauri/, references/, or dev tools.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

const INCLUDE = ['index.html', 'manifest.webmanifest', 'css', 'js', 'fonts', 'icons'];

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (entry === '.DS_Store') continue;
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

for (const item of INCLUDE) {
  const src = path.join(rootDir, item);
  if (fs.existsSync(src)) {
    copyRecursive(src, path.join(distDir, item));
  }
}

console.log(`Staged static frontend into ${distDir}`);
