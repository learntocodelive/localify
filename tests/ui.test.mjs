import test from 'node:test';
import assert from 'node:assert/strict';
import { artworkUrl, fmtBytes, fmtTime, trackCount } from '../apps/web/public/ui/kit/controls.js';
import { downloadLabel, downloadProgress } from '../apps/web/public/ui/kit/library.js';
import { isPlaying, renderPlayer } from '../apps/web/public/ui/kit/player.js';
import { MAX_UPLOAD_BYTES, inferAudioUploadInfo, titleFromFilename } from '../apps/web/public/ui/kit/upload.js';
import { PLAYER_STATES } from '../packages/player/index.js';

test('artworkUrl accepts safe artwork IDs and falls back for traversal or external URLs', () => {
  assert.equal(artworkUrl({ artwork_id: 'cover-01' }), '/api/v1/artwork/cover-01');
  for (const artworkId of ['../other', 'https://example.com', 'a?b', 'a/b', null]) {
    assert.equal(artworkUrl({ artworkId }), artworkUrl());
  }
});

test('format helpers format durations, track counts, and byte sizes', () => {
  assert.equal(fmtTime(65.99), '1:05');
  assert.equal(fmtTime(NaN), '0:00');
  assert.equal(trackCount(1), '1 track');
  assert.equal(trackCount(0), '0 tracks');
  assert.equal(fmtBytes(1024 * 1024), '1.00 MiB');
});

test('download progress and labels describe queued, active, partial, and complete states', () => {
  assert.equal(downloadLabel({ state: 'COMPLETE' }), 'Downloaded');
  assert.equal(downloadLabel({ state: 'PARTIAL', active: true }), 'Downloading');
  assert.equal(downloadLabel({ state: 'ABSENT', queued: true }), 'Queued');

  const prog = downloadProgress({
    state: 'PARTIAL',
    active: true,
    bytesDone: 1024 * 1024,
    totalBytes: 4 * 1024 * 1024,
  });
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

test('isPlaying reflects active playback and pending resume/buffer transitions', () => {
  for (const state of Object.values(PLAYER_STATES)) {
    assert.equal(
      isPlaying({ state }),
      ['PREPARING', 'PLAYING', 'BUFFERING', 'RESUMING'].includes(state),
      state,
    );
  }
});

test('titleFromFilename normalizes underscores, strips extensions, and defaults blank names', () => {
  assert.equal(titleFromFilename('My_New_Song_Final.mp3'), 'My New Song Final');
  assert.equal(titleFromFilename('demo.flac'), 'demo');
  assert.equal(titleFromFilename(''), 'Untitled track');
});

test('inferAudioUploadInfo accepts supported formats and rejects empty, unsupported, or oversized files', () => {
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

function createFakeElement(id) {
  let text = '';
  let textReplaces = 0;
  let valueUpdates = 0;
  const styles = new Map();
  const dataset = {};
  const attrs = new Map();
  const child = {
    get nodeValue() { return text; },
    set nodeValue(v) { text = String(v); valueUpdates += 1; },
  };
  return {
    id,
    open: false,
    hidden: false,
    disabled: false,
    checked: false,
    max: 100,
    value: 0,
    title: '',
    ariaLabel: '',
    ariaPressed: '',
    ariaValueText: '',
    className: '',
    dataset,
    style: {
      width: '',
      transform: '',
      setProperty(k, v) { styles.set(k, v); },
      getPropertyValue(k) { return styles.get(k) || ''; },
    },
    get firstChild() { return child; },
    get textContent() { return text; },
    set textContent(v) { text = String(v); textReplaces += 1; },
    get _textReplaces() { return textReplaces; },
    get _valueUpdates() { return valueUpdates; },
    set innerHTML(_v) {},
    get innerHTML() { return ''; },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); },
    replaceChildren() {},
    append() {},
    addEventListener() {},
    scrollTop: 0,
    querySelector() { return null; },
    classList: { toggle() {}, add() {}, remove() {} },
  };
}

test('renderPlayer uses compositor transform for mini-progress-fill and skips hidden sheet/redundant text updates on timeupdate', (t) => {
  const els = new Map();
  const origDoc = globalThis.document;
  t.after(() => { globalThis.document = origDoc; });
  globalThis.document = {
    getElementById(id) {
      if (!els.has(id)) els.set(id, createFakeElement(id));
      return els.get(id);
    },
    createElement(tag) {
      return createFakeElement(tag);
    },
  };

  const track = { id: 'tr-1', media_id: 'm-1', title: 'Track 1', artist: 'Artist 1', duration_ms: 100000 };
  const tracks = [track];
  const baseSnap = {
    state: PLAYER_STATES.PLAYING,
    currentTrack: track,
    currentTrackId: track.id,
    currentIndex: 0,
    queue: [track.id],
    currentTime: 0,
    duration: 100,
    shuffle: false,
    repeat: 'off',
    autoplay: true,
    error: null,
    sleepTimer: { active: false, mode: 'off', deadlineMs: null, remainingMs: 0 },
  };

  renderPlayer({ ...baseSnap, currentTime: 10.1 }, tracks, false, () => {}, () => [], () => null);
  const fill = els.get('mini-progress-fill');
  assert.equal(fill.style.width, '', 'mini-progress-fill must not animate layout-triggering width');
  assert.equal(fill.style.transform, 'scaleX(0.1010)');

  const sheetTime = els.get('time-current');
  const miniTime = els.get('mini-time-current');
  const replacesAfterInit = sheetTime._textReplaces;
  const miniReplacesAfterInit = miniTime._textReplaces;

  // Same second tick while player-sheet is closed: no textContent node replacement, no hidden sheet updates
  renderPlayer({ ...baseSnap, currentTime: 10.4 }, tracks, false, () => {}, () => [], () => null);
  assert.equal(fill.style.transform, 'scaleX(0.1040)');
  assert.equal(sheetTime._textReplaces, replacesAfterInit, 'closed player-sheet time-current must not replace text node');
  assert.equal(miniTime._textReplaces, miniReplacesAfterInit, 'mini-time-current must not replace text node');

  // Next second tick while player-sheet is closed: update via nodeValue without replacing text nodes
  renderPlayer({ ...baseSnap, currentTime: 11.2 }, tracks, false, () => {}, () => [], () => null);
  assert.equal(fill.style.transform, 'scaleX(0.1120)');
  assert.equal(miniTime.textContent, '0:11');
  assert.equal(miniTime._textReplaces, miniReplacesAfterInit, 'mini-time-current should update nodeValue instead of replacing textContent');
  assert.equal(sheetTime.textContent, '0:10', 'closed player-sheet should defer seek text updates until opened');

  // Opening player-sheet immediately syncs seek bar and time text
  els.get('player-sheet').open = true;
  renderPlayer({ ...baseSnap, currentTime: 11.2 }, tracks, false, () => {}, () => [], () => null);
  assert.equal(sheetTime.textContent, '0:11');
  assert.equal(els.get('seek-bar').value, 11.2);
  assert.equal(els.get('seek-bar').ariaValueText, '0:11 of 1:40');
});
