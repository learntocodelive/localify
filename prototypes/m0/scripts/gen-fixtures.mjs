#!/usr/bin/env node
/**
 * Generates deterministic AAC-LC 128 kbps .m4a (+faststart) audio fixtures
 * and 512x512 .webp cover art for Milestone 0 testing using local ffmpeg/ffprobe.
 *
 * Tracks:
 *  - m0-track-1: 12s C-major warm chord (~200 KB) — quick auto-advance test
 *  - m0-track-2: 12s A-minor arpeggio (~200 KB)  — quick auto-advance test
 *  - m0-track-3: 150s (~2.4 MiB, 3 x 1 MiB slices) — multi-slice Range & seeking test
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, '..', 'public', 'fixtures');
fs.mkdirSync(OUT_DIR, { recursive: true });

const TRACKS = [
  {
    id: 'm0-track-1',
    title: 'Horizon Pulse (Auto-Advance 1)',
    artist: 'Localify M0 Synth',
    album: 'Milestone 0 Test Suite',
    durationSec: 12,
    bitrate: '128k',
    expr: '0.22*sin(2*PI*261.63*t)+0.16*sin(2*PI*329.63*t)+0.14*sin(2*PI*392.00*t)+0.06*sin(2*PI*523.25*t)*(0.5+0.5*sin(2*PI*1.0*t))',
    color: '0x1e293b',
    accent: '0x38bdf8',
    label: 'M0-1',
  },
  {
    id: 'm0-track-2',
    title: 'Night Drift (Auto-Advance 2)',
    artist: 'Localify M0 Synth',
    album: 'Milestone 0 Test Suite',
    durationSec: 12,
    bitrate: '128k',
    expr: '0.22*sin(2*PI*220.00*t)+0.16*sin(2*PI*261.63*t)+0.14*sin(2*PI*329.63*t)+0.06*sin(2*PI*440.00*t)*(0.5+0.5*sin(2*PI*1.5*t))',
    color: '0x1f1b2e',
    accent: '0xa78bfa',
    label: 'M0-2',
  },
  {
    id: 'm0-track-3',
    title: 'Slice Runner (Multi-MiB Seek Test)',
    artist: 'Localify M0 Synth',
    album: 'Milestone 0 Test Suite',
    durationSec: 150,
    bitrate: '128k',
    // Pitch rises gently across the 150s so seeking audibly proves exact byte offset!
    expr: '0.20*sin(2*PI*(196+220*(t/150))*t)+0.12*sin(2*PI*(293.66+220*(t/150))*t)+0.05*sin(2*PI*2*t)',
    color: '0x0f2922',
    accent: '0x34d399',
    label: 'M0-3',
  },
];

function run(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (res.status !== 0) {
    throw new Error(`${cmd} failed (exit ${res.status}):\n${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

function sha256File(filePath) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

function probeDurationMs(filePath) {
  const out = run('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    filePath,
  ]).trim();
  return Math.round(Number.parseFloat(out) * 1000);
}

const manifest = [];

for (const track of TRACKS) {
  const audioPath = path.join(OUT_DIR, `${track.id}.m4a`);
  const coverPath = path.join(OUT_DIR, `${track.id}.webp`);

  console.log(`Generating ${track.id}.m4a (${track.durationSec}s @ ${track.bitrate} AAC-LC +faststart)...`);
  run('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', `aevalsrc=${track.expr}:s=44100:d=${track.durationSec}`,
    '-af', `afade=t=in:st=0:d=0.4,afade=t=out:st=${Math.max(0, track.durationSec - 0.6)}:d=0.6`,
    '-ac', '2',
    '-ar', '44100',
    '-c:a', 'aac',
    '-profile:a', 'aac_low',
    '-b:a', track.bitrate,
    '-movflags', '+faststart',
    audioPath,
  ]);

  console.log(`Generating ${track.id}.webp (512x512 cover)...`);
  run('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', `color=c=${track.color}:s=512x512:d=1`,
    '-vf', `drawbox=x=48:y=48:w=416:h=416:color=${track.accent}@0.28:t=fill,drawbox=x=48:y=48:w=416:h=416:color=${track.accent}:t=10,drawbox=x=160:y=160:w=192:h=192:color=${track.accent}@0.85:t=fill`,
    '-frames:v', '1',
    '-c:v', 'libwebp',
    '-quality', '85',
    coverPath,
  ]);

  const bytes = fs.statSync(audioPath).size;
  const coverBytes = fs.statSync(coverPath).size;
  manifest.push({
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    durationMs: probeDurationMs(audioPath),
    bytes,
    slices1MiB: Math.ceil(bytes / (1024 * 1024)),
    sha256: sha256File(audioPath),
    mime: 'audio/mp4',
    coverUrl: `/fixtures/${track.id}.webp`,
    coverBytes,
    virtualUrl: `/local-media/m0/${track.id}.m4a`,
    upstreamUrl: `/api/v0/media/${track.id}`,
    fixtureUrl: `/fixtures/${track.id}.m4a`,
  });
}

const manifestPath = path.join(OUT_DIR, 'manifest.json');
fs.writeFileSync(manifestPath, `${JSON.stringify({ generatedAt: new Date().toISOString(), tracks: manifest }, null, 2)}\n`);
console.log(`\nWrote ${manifestPath}`);
for (const t of manifest) {
  console.log(`  - ${t.id}: ${(t.bytes / 1024).toFixed(1)} KiB (${t.slices1MiB} slice(s)), ${(t.durationMs / 1000).toFixed(1)}s, cover ${(t.coverBytes / 1024).toFixed(1)} KiB`);
}
