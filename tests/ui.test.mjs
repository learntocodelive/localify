import test from 'node:test';
import assert from 'node:assert/strict';
import { artworkUrl, fmtBytes, fmtTime, trackCount } from '../apps/web/public/ui/kit/controls.js';
import { downloadLabel, downloadProgress } from '../apps/web/public/ui/kit/library.js';
import { isPlaying } from '../apps/web/public/ui/kit/player.js';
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
