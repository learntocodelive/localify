#!/usr/bin/env node
/**
 * Syncs pure ESM browser modules from packages/media-cache and packages/player
 * into apps/web/public/vendor/ so the PWA requires zero bundler/build step.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const VENDOR_DIR = path.join(ROOT_DIR, 'apps', 'web', 'public', 'vendor');

const MAPPINGS = [
  {
    from: path.join(ROOT_DIR, 'packages', 'media-cache'),
    to: path.join(VENDOR_DIR, 'media-cache'),
    files: ['index.js', 'download-manager.js'],
  },
  {
    from: path.join(ROOT_DIR, 'packages', 'player'),
    to: path.join(VENDOR_DIR, 'player'),
    files: ['index.js', 'autoplay.js', 'sleep-timer.js', 'media-session.js', 'audio-resume.js'],
  },
  {
    from: path.join(ROOT_DIR, 'packages', 'sync'),
    to: path.join(VENDOR_DIR, 'sync'),
    files: ['index.js', 'store.js', 'engine.js'],
  },
];

export function syncWebVendor() {
  fs.rmSync(VENDOR_DIR, { recursive: true, force: true });
  let count = 0;
  for (const m of MAPPINGS) {
    fs.mkdirSync(m.to, { recursive: true });
    for (const file of m.files) {
      fs.copyFileSync(path.join(m.from, file), path.join(m.to, file));
      count += 1;
    }
  }
  return count;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const count = syncWebVendor();
  console.log(`Synced ${count} browser ES module(s) into apps/web/public/vendor/`);
}
