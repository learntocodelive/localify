#!/usr/bin/env node
/**
 * Live Backblaze B2 Milestone 0 benchmark (reads .localify/config.json & .localify/secrets.env locally,
 * never prints secrets, always cleans up probe objects under .localify-m0-bench/).
 *
 * Benchmarks a realistic 5-minute 128 kbps AAC song payload (~4.80 MiB):
 *  1. Local Web Crypto SHA-256 / SHA-1 CPU timing (same API used inside Cloudflare Workers)
 *  2. B2 PUT (signed SHA-256 vs UNSIGNED-PAYLOAD)
 *  3. Sequential 1 MiB Range GETs (cold progressive slice simulation)
 *  4. Cross-slice Range GET (206 verification & byte integrity)
 *  5. Cleanup DELETE
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { signedS3Request } from '../../../scripts/lib/storage-b2.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');
const CONFIG_PATH = path.join(ROOT_DIR, '.localify', 'config.json');
const SECRETS_PATH = path.join(ROOT_DIR, '.localify', 'secrets.env');

function loadSecrets() {
  const out = {};
  for (const line of fs.readFileSync(SECRETS_PATH, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq === -1) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if (v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1).replace(/'\\''/g, "'");
    out[k] = v;
  }
  return out;
}

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const secrets = loadSecrets();

if (config.storage?.profile !== 'b2') {
  console.log(`Active storage profile is "${config.storage?.profile}"; skipping B2-specific benchmark.`);
  process.exit(0);
}

const { bucket, endpoint, region } = config.storage;
const keyId = secrets.B2_KEY_ID;
const applicationKey = secrets.B2_APPLICATION_KEY;
if (!keyId || !applicationKey) {
  throw new Error('Missing B2_KEY_ID or B2_APPLICATION_KEY in .localify/secrets.env');
}

const PAYLOAD_BYTES = Math.round(4.8 * 1024 * 1024); // ~5-min song @ 128 kbps AAC
const SLICE_SIZE = 1024 * 1024;
const payload = crypto.randomBytes(PAYLOAD_BYTES);
const probeKey = `.localify-m0-bench/${crypto.randomBytes(8).toString('hex')}.bin`;

console.log(`Localify M0 Live Backblaze B2 Benchmark`);
console.log(`  Bucket  : ${bucket} (${region})`);
console.log(`  Payload : ${(PAYLOAD_BYTES / (1024 * 1024)).toFixed(2)} MiB (${Math.ceil(PAYLOAD_BYTES / SLICE_SIZE)} x 1 MiB slices)`);
console.log('');

// 1. Web Crypto hash timings (measures raw digest cost for Workers Free 10 ms CPU budget)
for (const algo of ['SHA-256', 'SHA-1']) {
  const runs = [];
  let hex = '';
  for (let i = 0; i < 5; i += 1) {
    const t0 = performance.now();
    const digest = await crypto.webcrypto.subtle.digest(algo, payload);
    const t1 = performance.now();
    runs.push(t1 - t0);
    hex = Buffer.from(digest).toString('hex');
  }
  runs.sort((a, b) => a - b);
  const median = runs[Math.floor(runs.length / 2)];
  console.log(`  Web Crypto ${algo.padEnd(7)} (4.8 MiB): median ${median.toFixed(2)} ms (min ${runs[0].toFixed(2)} ms, max ${runs[runs.length - 1].toFixed(2)} ms) [${hex.slice(0, 12)}…]`);
}
console.log('');

// 2. PUT to B2
let uploaded = false;
try {
  const tPut0 = performance.now();
  const putRes = await signedS3Request({
    method: 'PUT',
    endpoint,
    region,
    bucket,
    key: probeKey,
    accessKeyId: keyId,
    secretAccessKey: applicationKey,
    body: payload,
    headers: { 'content-type': 'audio/mp4' },
    timeoutMs: 60000,
  });
  const tPut1 = performance.now();
  if (!putRes.ok) {
    throw new Error(`PUT failed: HTTP ${putRes.status} ${(await putRes.text().catch(() => '')).slice(0, 200)}`);
  }
  uploaded = true;
  console.log(`  PUT 4.80 MiB (signed SHA-256) : HTTP ${putRes.status} in ${(tPut1 - tPut0).toFixed(0)} ms (${((PAYLOAD_BYTES / (1024 * 1024)) / ((tPut1 - tPut0) / 1000)).toFixed(2)} MiB/s)`);

  // 3. First slice GET (time-to-first-play proxy) + remaining 1 MiB slices
  const sliceTimes = [];
  let totalReadBytes = 0;
  const sliceCount = Math.ceil(PAYLOAD_BYTES / SLICE_SIZE);
  for (let i = 0; i < sliceCount; i += 1) {
    const start = i * SLICE_SIZE;
    const end = Math.min(PAYLOAD_BYTES - 1, start + SLICE_SIZE - 1);
    const t0 = performance.now();
    const res = await signedS3Request({
      method: 'GET',
      endpoint,
      region,
      bucket,
      key: probeKey,
      accessKeyId: keyId,
      secretAccessKey: applicationKey,
      headers: { range: `bytes=${start}-${end}` },
      timeoutMs: 30000,
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const t1 = performance.now();
    if (res.status !== 206 || !buf.equals(payload.subarray(start, end + 1))) {
      throw new Error(`Slice ${i} mismatch (HTTP ${res.status}, len ${buf.length})`);
    }
    totalReadBytes += buf.length;
    sliceTimes.push(t1 - t0);
    console.log(`  GET slice ${i} (bytes=${start}-${end}) : HTTP 206 in ${(t1 - t0).toFixed(0)} ms (${(buf.length / 1024).toFixed(0)} KiB, exact match)`);
  }

  // 4. Cross-slice Range GET (straddles 1 MiB boundary)
  const cs = SLICE_SIZE - 128;
  const ce = SLICE_SIZE + 255;
  const tCross0 = performance.now();
  const crossRes = await signedS3Request({
    method: 'GET',
    endpoint,
    region,
    bucket,
    key: probeKey,
    accessKeyId: keyId,
    secretAccessKey: applicationKey,
    headers: { range: `bytes=${cs}-${ce}` },
    timeoutMs: 30000,
  });
  const crossBuf = Buffer.from(await crossRes.arrayBuffer());
  const tCross1 = performance.now();
  if (crossRes.status !== 206 || !crossBuf.equals(payload.subarray(cs, ce + 1))) {
    throw new Error(`Cross-slice GET mismatch (HTTP ${crossRes.status})`);
  }
  console.log(`  GET cross-slice (${cs}-${ce}) : HTTP 206 in ${(tCross1 - tCross0).toFixed(0)} ms (384 B, exact match)`);
  console.log('');
  console.log(`  Summary: first-slice latency=${sliceTimes[0].toFixed(0)} ms, total=${totalReadBytes} B exact match.`);
} finally {
  if (uploaded) {
    const tDel0 = performance.now();
    const delRes = await signedS3Request({
      method: 'DELETE',
      endpoint,
      region,
      bucket,
      key: probeKey,
      accessKeyId: keyId,
      secretAccessKey: applicationKey,
      timeoutMs: 15000,
    });
    const tDel1 = performance.now();
    console.log(`  DELETE cleanup                : HTTP ${delRes.status} in ${(tDel1 - tDel0).toFixed(0)} ms`);
  }
}
