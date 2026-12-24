/**
 * @localify/ingestion — Local FFmpeg / FFprobe Pipeline
 * Zero shell interpolation (`spawnSync` with argument arrays only).
 *
 * Outputs:
 *  - Audio: AAC-LC, 128 kbps stereo, 44.1 kHz, `.m4a` (`-movflags +faststart`), 2-pass `loudnorm`
 *  - Cover: 512x512 square-cropped `.webp`
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { MAX_TRACK_BYTES } from '../contracts/index.js';

const TARGET_LUFS = -14;
const TARGET_TP = -1.5;
const TARGET_LRA = 11;

function runBinary(cmd, args, { timeoutMs = 120_000 } = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    throw Object.assign(new Error(`Failed to run ${cmd}: ${res.error.message}`), { code: 'MEDIA_TOOL_ERROR' });
  }
  return res;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function pickTag(tags, keys) {
  if (!tags) return null;
  for (const k of Object.keys(tags)) {
    const low = k.toLowerCase();
    if (keys.includes(low)) {
      const val = String(tags[k] || '').trim();
      if (val) return val;
    }
  }
  return null;
}

function parseYear(raw) {
  if (!raw) return null;
  const m = String(raw).match(/\b(19|20)\d{2}\b/);
  return m ? Number.parseInt(m[0], 10) : null;
}

/**
 * Inspects an audio file with `ffprobe` and extracts duration, stream info, tags, and cover presence.
 */
export function probeMedia(inputPath) {
  const res = runBinary('ffprobe', [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    inputPath,
  ]);
  if (res.status !== 0) {
    throw Object.assign(new Error(`ffprobe failed: ${res.stderr.trim() || `exit ${res.status}`}`), {
      code: 'PROBE_FAILED',
    });
  }
  const info = JSON.parse(res.stdout || '{}');
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const audioStream = streams.find((s) => s.codec_type === 'audio');
  if (!audioStream) {
    throw Object.assign(new Error('No audio stream found in source file.'), { code: 'NO_AUDIO_STREAM' });
  }
  const hasCoverArt = streams.some(
    (s) => s.codec_type === 'video' && (s.disposition?.attached_pic === 1 || ['mjpeg', 'png', 'webp', 'bmp'].includes(s.codec_name)),
  );
  const tags = { ...(info.format?.tags || {}), ...(audioStream.tags || {}) };
  const durationSec = Number.parseFloat(info.format?.duration || audioStream.duration || '0');
  const fallbackTitle = path.basename(inputPath, path.extname(inputPath));

  return {
    durationMs: Number.isFinite(durationSec) ? Math.max(0, Math.round(durationSec * 1000)) : 0,
    codec: audioStream.codec_name || null,
    sampleRate: audioStream.sample_rate ? Number.parseInt(audioStream.sample_rate, 10) : null,
    channels: audioStream.channels ? Number.parseInt(audioStream.channels, 10) : null,
    bitrate: info.format?.bit_rate ? Number.parseInt(info.format.bit_rate, 10) : null,
    hasCoverArt,
    title: pickTag(tags, ['title']) || fallbackTitle,
    artist: pickTag(tags, ['artist', 'album_artist', 'author']),
    album: pickTag(tags, ['album']),
    albumArtist: pickTag(tags, ['album_artist']),
    genre: pickTag(tags, ['genre']),
    year: parseYear(pickTag(tags, ['date', 'year'])),
  };
}

function parseLoudnormStats(stderr) {
  const match = stderr.match(/\{\s*"input_i"[\s\S]*?\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]);
    if (!Number.isFinite(Number.parseFloat(parsed.input_i))) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Transcodes input audio to 128 kbps AAC-LC `.m4a` (+faststart) with 2-pass `loudnorm`.
 */
export function transcodeToM4a(inputPath, outputPath, { bitrate = '128k', normalizeLoudness = true } = {}) {
  let loudnormFilter = null;
  let measured = null;

  if (normalizeLoudness) {
    // Pass 1: measure loudness
    const p1 = runBinary('ffmpeg', [
      '-hide_banner',
      '-nostats',
      '-i', inputPath,
      '-vn',
      '-af', `loudnorm=I=${TARGET_LUFS}:TP=${TARGET_TP}:LRA=${TARGET_LRA}:print_format=json`,
      '-f', 'null',
      '-',
    ]);
    if (p1.status === 0) {
      const stats = parseLoudnormStats(p1.stderr || '');
      if (stats) {
        measured = {
          loudnessLufs: Number.parseFloat(stats.input_i),
          truePeakDb: Number.parseFloat(stats.input_tp),
        };
        const usableLinear =
          Number.isFinite(Number.parseFloat(stats.input_thresh)) &&
          Number.isFinite(Number.parseFloat(stats.target_offset)) &&
          Number.parseFloat(stats.input_i) > -60;
        if (usableLinear) {
          loudnormFilter =
            `loudnorm=I=${TARGET_LUFS}:TP=${TARGET_TP}:LRA=${TARGET_LRA}` +
            `:measured_I=${stats.input_i}:measured_TP=${stats.input_tp}` +
            `:measured_LRA=${stats.input_lra}:measured_thresh=${stats.input_thresh}` +
            `:offset=${stats.target_offset}:linear=true`;
        }
      }
    }
  }

  const args = ['-y', '-hide_banner', '-i', inputPath, '-vn'];
  if (loudnormFilter) args.push('-af', loudnormFilter);
  args.push(
    '-ac', '2',
    '-ar', '44100',
    '-c:a', 'aac',
    '-profile:a', 'aac_low',
    '-b:a', bitrate,
    '-movflags', '+faststart',
    outputPath,
  );

  const p2 = runBinary('ffmpeg', args);
  if (p2.status !== 0) {
    throw Object.assign(new Error(`ffmpeg transcode failed: ${p2.stderr.trim() || `exit ${p2.status}`}`), {
      code: 'TRANSCODE_FAILED',
    });
  }

  const bytes = fs.statSync(outputPath).size;
  if (bytes > MAX_TRACK_BYTES) {
    throw Object.assign(
      new Error(`Transcoded audio (${bytes} bytes) exceeds v1 25 MiB limit.`),
      { code: 'PAYLOAD_TOO_LARGE' },
    );
  }

  return {
    outputPath,
    bytes,
    sha256: sha256File(outputPath),
    mime: 'audio/mp4',
    codec: 'aac',
    normalized: Boolean(loudnormFilter),
    loudnessLufs: measured && Number.isFinite(measured.loudnessLufs) ? measured.loudnessLufs : null,
    truePeakDb: measured && Number.isFinite(measured.truePeakDb) ? measured.truePeakDb : null,
  };
}

/**
 * Extracts embedded artwork and outputs a center-cropped 512x512 `.webp` cover image.
 */
export function extractCoverWebp(inputPath, outputPath, { size = 512, quality = 82 } = {}) {
  const res = runBinary('ffmpeg', [
    '-y',
    '-hide_banner',
    '-i', inputPath,
    '-an',
    '-map', '0:v:0',
    '-vf', `scale=${size}:${size}:force_original_aspect_ratio=increase,crop=${size}:${size}`,
    '-frames:v', '1',
    '-c:v', 'libwebp',
    '-quality', String(quality),
    outputPath,
  ]);
  if (res.status !== 0 || !fs.existsSync(outputPath)) {
    return null;
  }
  return {
    outputPath,
    bytes: fs.statSync(outputPath).size,
    sha256: sha256File(outputPath),
    mime: 'image/webp',
  };
}

/**
 * Runs the complete local pipeline (probe -> 2-pass loudnorm AAC .m4a -> optional 512x512 .webp cover).
 * Always returns a `cleanup()` callback to remove temporary files.
 */
export function processAudioFile(inputPath, { normalizeLoudness = true, bitrate = '128k' } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localify-ingest-'));
  const cleanup = () => fs.rmSync(tmpDir, { recursive: true, force: true });

  try {
    const meta = probeMedia(inputPath);
    const audioOut = path.join(tmpDir, 'audio.m4a');
    const audio = transcodeToM4a(inputPath, audioOut, { bitrate, normalizeLoudness });

    let artwork = null;
    if (meta.hasCoverArt) {
      const artOut = path.join(tmpDir, 'cover.webp');
      artwork = extractCoverWebp(inputPath, artOut);
    }

    const outMeta = probeMedia(audioOut);
    return {
      tmpDir,
      cleanup,
      audio,
      artwork,
      metadata: {
        title: meta.title,
        artist: meta.artist,
        album: meta.album,
        albumArtist: meta.albumArtist,
        durationMs: outMeta.durationMs || meta.durationMs,
        genre: meta.genre,
        year: meta.year,
        loudnessLufs: audio.loudnessLufs,
        truePeakDb: audio.truePeakDb,
      },
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}
