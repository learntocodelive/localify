import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { artworkUrl, fmtBytes, fmtTime, trackCount } from '../apps/web/public/ui/kit/controls.js';
import { downloadLabel, downloadProgress } from '../apps/web/public/ui/kit/library.js';
import { isPlaying } from '../apps/web/public/ui/kit/player.js';
import { MAX_UPLOAD_BYTES, inferAudioUploadInfo, titleFromFilename } from '../apps/web/public/ui/kit/upload.js';
import { PLAYER_STATES } from '../packages/player/index.js';

const root = new URL('../apps/web/public/', import.meta.url);

test('Home Screen icons use the declared PNG sizes and are available offline', () => {
  const html = readFileSync(new URL('index.html', root), 'utf8');
  const manifest = JSON.parse(readFileSync(new URL('manifest.webmanifest', root), 'utf8'));
  const sw = readFileSync(new URL('sw.js', root), 'utf8');
  const appleIcon = html.match(/<link [^>]*rel="apple-touch-icon"[^>]*>/)?.[0];
  assert.ok(appleIcon);
  const touchPath = appleIcon.match(/href="([^"]+)"/)[1];
  const icons = [{ src: touchPath, sizes: '180x180' }, ...manifest.icons];
  for (const size of ['192x192', '512x512']) {
    assert.ok(manifest.icons.some(icon => icon.sizes === size && icon.type === 'image/png'));
  }
  for (const { src, sizes } of icons) {
    const png = readFileSync(new URL(src.slice(1), root));
    assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16) + 'x' + png.readUInt32BE(20), sizes);
    assert.ok(sw.includes(src));
  }
});

test('The offline shell includes every UI kit asset and excludes private content', () => {
  const sw = readFileSync(new URL('sw.js', root), 'utf8');
  const list = sw.match(/const SHELL_ASSETS = \[([\s\S]*?)\];/)[1];
  const assets = [...list.matchAll(/['"]([^'"]+)['"]/g)].map(match => match[1]);
  for (const file of readdirSync(new URL('ui/kit/', root))) {
    if (/\.(js|css|svg)$/.test(file)) assert.ok(assets.includes('/ui/kit/' + file), file);
  }
  for (const asset of assets) {
    assert.doesNotMatch(asset, /^\/(api|local-media)\//);
    assert.ok(readFileSync(new URL(asset === '/' ? 'index.html' : asset.slice(1), root)).length);
  }
});

test('Player and library share safe artwork paths and readable labels', () => {
  assert.equal(artworkUrl({ artwork_id: 'cover-01' }), '/api/v1/artwork/cover-01');
  for (const artworkId of ['../other', 'https://example.com', 'a?b', 'a/b', null]) {
    assert.equal(artworkUrl({ artworkId }), artworkUrl());
  }
  assert.equal(fmtTime(65.99), '1:05');
  assert.equal(fmtTime(NaN), '0:00');
  assert.equal(trackCount(1), '1 track');
  assert.equal(trackCount(0), '0 tracks');
  assert.equal(downloadLabel({ state: 'COMPLETE' }), 'Downloaded');
  assert.equal(downloadLabel({ state: 'PARTIAL', active: true }), 'Downloading');
  assert.equal(downloadLabel({ state: 'ABSENT', queued: true }), 'Queued');
  assert.equal(fmtBytes(1024 * 1024), '1.00 MiB');
  const prog = downloadProgress({ state: 'PARTIAL', active: true, bytesDone: 1024 * 1024, totalBytes: 4 * 1024 * 1024 });
  assert.deepEqual(prog, {
    pct: 25,
    bytesDone: 1024 * 1024,
    totalBytes: 4 * 1024 * 1024,
    remainingBytes: 3 * 1024 * 1024,
    hasBytes: true,
  });
  assert.equal(
    downloadLabel({ state: 'PARTIAL', active: true, bytesDone: 1024 * 1024, totalBytes: 4 * 1024 * 1024 }),
    'Downloading · 25% (1.00 MiB / 4.00 MiB · 3.00 MiB left)',
  );
  assert.equal(
    downloadLabel({ state: 'PARTIAL', bytesDone: 1024 * 1024, totalBytes: 4 * 1024 * 1024 }),
    'Partly downloaded · 25% (3.00 MiB left)',
  );
});

test('Transport shows pause during playback and pending transitions', () => {
  for (const state of Object.values(PLAYER_STATES)) {
    assert.equal(isPlaying({ state }), ['PREPARING', 'PLAYING', 'BUFFERING', 'RESUMING'].includes(state), state);
  }
});

test('Browser upload helpers normalize titles and validate audio formats and size limits', () => {
  assert.equal(titleFromFilename('My_New_Song_Final.mp3'), 'My New Song Final');
  assert.equal(titleFromFilename('demo.flac'), 'demo');
  assert.equal(titleFromFilename(''), 'Untitled track');

  assert.deepEqual(inferAudioUploadInfo({ name: 'track.mp3', type: 'audio/mpeg', size: 1024 }), {
    ok: true,
    mime: 'audio/mpeg',
    codec: 'mp3',
    ext: 'mp3',
  });
  assert.deepEqual(inferAudioUploadInfo({ name: 'track.m4a', type: '', size: 1024 }), {
    ok: true,
    mime: 'audio/mp4',
    codec: 'aac',
    ext: 'm4a',
  });
  assert.equal(inferAudioUploadInfo({ name: 'track.flac', type: 'audio/flac', size: 1024 }).ext, 'flac');
  assert.equal(inferAudioUploadInfo({ name: 'big.mp3', type: 'audio/mpeg', size: MAX_UPLOAD_BYTES + 1 }).tooLarge, true);
  assert.equal(inferAudioUploadInfo({ name: 'notes.txt', type: 'text/plain', size: 100 }).ok, false);
  assert.equal(inferAudioUploadInfo({ name: 'empty.mp3', type: 'audio/mpeg', size: 0 }).ok, false);
});
