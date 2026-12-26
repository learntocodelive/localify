// Optional local benchmark. Requires Playwright with Chromium. No live credentials or music.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const { chromium } = createRequire(import.meta.url)('playwright');
const count = Number(process.env.TRACKS || 5000);
const rate = Number(process.env.CPU || 1);
assert.ok(Number.isInteger(count) && count >= 3);
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html', '.png': 'image/png' };
const root = new URL('../apps/web/public/', import.meta.url);
let slow = false;
let rejected = false;
let upstream = 0;
const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname.startsWith('/api/')) {
    if (pathname.startsWith('/api/v1/media/')) upstream++;
    const session = pathname === '/api/v1/auth/session';
    if (session && slow) await delay(350);
    res.writeHead(session && rejected ? 401 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(session
      ? { libraryId: 'fixture', csrfToken: 'test', session: { name: 'Fixture', expiresAt: Date.now() + 3600000 } }
      : { ok: true, changes: [], libraryId: 'fixture', cursor: 1 }));
    return;
  }
  if (slow) await delay(25);
  const file = new URL(pathname === '/' ? 'index.html' : pathname.slice(1), root);
  const data = file.href.startsWith(root.href) && await readFile(file).catch(() => null);
  res.writeHead(data ? 200 : 404, { 'content-type': mime[extname(pathname)] || 'text/html', 'cache-control': 'no-store' });
  res.end(data || '');
});
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      if (document.querySelector('#app-view:not([hidden]) .track-row')) {
        observer.disconnect();
        requestAnimationFrame(() => setTimeout(() => { window.libraryFrame = performance.now(); }, 0));
      }
    });
    observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
  });
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.waitForFunction(() => navigator.serviceWorker.controller && document.querySelector('#sync-label')?.textContent === 'Synced');
  await page.evaluate(async count => {
    const { createIndexedDbSyncStore } = await import('/vendor/sync/index.js');
    const tracks = Array.from({ length: count }, (_, i) => ({
      id: 't' + i, title: 'Song ' + i, artist: 'Artist ' + (i % 30), album: 'Album ' + (i % 100),
      mood_json: '["bright","upbeat"]', media_id: 'm' + i, media_mime: 'audio/wav', created_at: count - i, duration_ms: 2000,
    }));
    const playlistItems = tracks.slice(0, 500).map((t, i) => ({ id: 'i' + i, playlist_id: 'pl', track_id: t.id, sort_key: i }));
    const store = createIndexedDbSyncStore();
    await store.replaceSnapshot({
      libraryId: 'fixture', cursor: 1, tracks, playlists: [{ id: 'pl', name: 'Favorites' }], playlistItems,
    });
    await Promise.all([store.getTracks(), store.getPlaylistItems()]);
    // Two seconds of silent PCM for actual cached <audio> playback.
    const wav = new Uint8Array(16044).fill(128);
    const view = new DataView(wav.buffer);
    const put = (offset, text) => wav.set(new TextEncoder().encode(text), offset);
    put(0, 'RIFF');
    put(8, 'WAVEfmt ');
    put(36, 'data');
    for (const [offset, value] of [[4, 16036], [16, 16], [24, 8000], [28, 8000], [40, 16000]]) view.setUint32(offset, value, true);
    for (const offset of [20, 22, 32, 34]) view.setUint16(offset, offset === 34 ? 8 : 1, true);
    const cache = await caches.open('localify-media-v1');
    for (const mediaId of ['m0', 'm1']) {
      await cache.put('/fixture/' + mediaId + '/meta.json', Response.json({ mediaId, libraryId: 'fixture', totalBytes: wav.length, contentType: 'audio/wav' }));
      await cache.put('/fixture/' + mediaId + '/part-0', new Response(wav));
    }
  }, count);
  slow = true;
  const cpu = await page.context().newCDPSession(page);
  await cpu.send('Emulation.setCPUThrottlingRate', { rate });
  const samples = [];
  for (let run = 0; run < 5; run++) {
    await page.reload({ waitUntil: 'commit' });
    await page.waitForFunction(() => window.libraryFrame);
    assert.equal(await page.locator('.track-main strong').first().textContent(), 'Song 0');
    samples.push(await page.evaluate(async () => {
      const result = { launch: window.libraryFrame };
      const frame = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      async function measure(name, action) {
        await frame();
        const start = performance.now();
        action();
        await frame();
        result[name] = performance.now() - start;
      }
      const click = selector => () => document.querySelector(selector).click();
      const search = value => () => {
        const input = document.querySelector('#search-input');
        input.value = value;
        input.dispatchEvent(new Event('input'));
      };
      await measure('search', search('artist 2'));
      await measure('clear', search(''));
      await measure('playlist', click('.playlist[data-color]'));
      await measure('downloads', click('[data-tab=offline]'));
      await measure('library', click('[data-tab=library]'));
      const audio = document.querySelector('audio');
      let playStart;
      const playing = new Promise(resolve => audio.addEventListener('playing', () => {
        result.audio = performance.now() - playStart;
        resolve();
      }, { once: true }));
      await measure('play', () => {
        playStart = performance.now();
        click('.track-main')();
      });
      await Promise.race([playing, new Promise((_, reject) => setTimeout(() => reject(Error('No cached playback')), 3000))]);
      await measure('pause', click('#mini-play'));
      await measure('resume', click('#mini-play'));
      await measure('player', click('#mini-expand-btn'));
      if (!document.querySelector('#player-sheet').open || !document.querySelector('.queue-item')) throw Error('Player did not open');
      await measure('next', click('#btn-next'));
      if (document.querySelector('#mini-title').textContent !== 'Song 1') throw Error('Queue did not advance');
      await measure('close', click('#sheet-close-btn'));
      return result;
    }));
    await page.waitForFunction(() => !document.querySelector('audio').paused && document.querySelector('audio').currentTime > 0, null, { timeout: 3000 });
  }
  console.log(count, 'tracks, CPU throttling', rate, 'x, ms to frame after dispatch. Launch from navigation start. Audio to playing event.');
  console.table(samples.map(sample => Object.fromEntries(Object.entries(sample).map(([k, v]) => [k, Math.round(v)]))));
  assert.equal(upstream, 0);
  await cpu.detach();
  await page.context().setOffline(true);
  await page.reload();
  await page.waitForFunction(() => window.libraryFrame);
  await page.locator('.track-main').first().click();
  await page.waitForFunction(() => !document.querySelector('audio').paused && document.querySelector('audio').currentTime > 0);
  // Exercise local edits and the bulk read cache before reconnecting.
  await page.locator('.more').first().click();
  await page.getByRole('button', { name: 'Edit track', exact: true }).click();
  await page.fill('#tr-title', 'Offline edit');
  await page.locator('#track-form [type=submit]').click();
  await page.waitForFunction(() => document.querySelector('.track-main strong').textContent === 'Offline edit');
  await page.reload();
  await page.waitForFunction(() => window.libraryFrame);
  assert.equal(await page.locator('.track-main strong').first().textContent(), 'Offline edit');
  await page.locator('.track-main').first().click();
  await page.waitForFunction(() => !document.querySelector('audio').paused);
  rejected = true;
  await page.context().setOffline(false);
  await page.waitForSelector('#login-view');
  assert.equal(await page.evaluate(() => document.querySelector('audio').paused), true);
  assert.equal(await page.evaluate(() => localStorage.getItem('localify.session.expiry')), null);
  await page.reload();
  await page.waitForSelector('#login-view');
  assert.equal(await page.evaluate(() => window.libraryFrame), undefined);
  const remaining = await page.evaluate(async () => {
    const { createIndexedDbSyncStore } = await import('/vendor/sync/index.js');
    const store = createIndexedDbSyncStore();
    await store.applyChangesBatch({ deletes: { tracks: ['t0'] }, cursor: 2 });
    const items = await store.getPlaylistItems();
    const tracks = await store.getTracks();
    return [tracks.length, items.length, items.some(item => item.track_id === 't0')];
  });
  assert.deepEqual(remaining, [count - 1, Math.min(count, 500) - 1, false]);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
}
