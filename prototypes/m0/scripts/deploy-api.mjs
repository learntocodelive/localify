#!/usr/bin/env node
/**
 * Deploys prototypes/m0 Worker + Static Assets directly via Cloudflare REST API
 * (zero wrangler download needed — ideal on slow links).
 * Reads .localify/config.json and .localify/secrets.env; never prints secrets.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const M0_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(M0_DIR, 'public');
const WORKER_PATH = path.join(M0_DIR, 'worker', 'index.js');
const ROOT_DIR = path.resolve(M0_DIR, '..', '..');

const WORKER_NAME = 'localify-m0';
const CF_API = 'https://api.cloudflare.com/client/v4';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.m4a': 'audio/mp4',
  '.png': 'image/png',
};

function loadSecrets() {
  const out = {};
  for (const line of fs.readFileSync(path.join(ROOT_DIR, '.localify', 'secrets.env'), 'utf8').split(/\r?\n/)) {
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

function collectFiles(dir, baseDir = dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full, baseDir));
    } else if (entry.isFile()) {
      const rel = `/${path.relative(baseDir, full).split(path.sep).join('/')}`;
      // Skip large .m4a files from Static Assets upload — those are served from private B2!
      if (rel.endsWith('.m4a')) continue;
      results.push({ path: rel, full });
    }
  }
  return results;
}

function assetHashHex(buf) {
  // Cloudflare Static Assets hash: first 16 bytes (32 hex chars) of SHA-256
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
}

const config = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, '.localify', 'config.json'), 'utf8'));
const secrets = loadSecrets();
const accountId = config.cloudflare.accountId;
const token = secrets.CLOUDFLARE_API_TOKEN;
if (!accountId || !token) throw new Error('Missing Cloudflare accountId or API token in .localify/');

const authHeaders = { authorization: `Bearer ${token}` };

// 1. Build Static Assets manifest
const files = collectFiles(PUBLIC_DIR);
const manifest = {};
const byHash = new Map();
for (const f of files) {
  const buf = fs.readFileSync(f.full);
  const hash = assetHashHex(buf);
  const ext = path.extname(f.path).toLowerCase();
  manifest[f.path] = { hash, size: buf.byteLength };
  byHash.set(hash, { buf, contentType: MIME[ext] || 'application/octet-stream', path: f.path });
}
console.log(`Prepared ${files.length} static asset(s) (skipped .m4a fixtures — served from private B2).`);

// 2. Create assets upload session
const sessRes = await fetch(`${CF_API}/accounts/${accountId}/workers/scripts/${WORKER_NAME}/assets-upload-session`, {
  method: 'POST',
  headers: { ...authHeaders, 'content-type': 'application/json' },
  body: JSON.stringify({ manifest }),
});
const sessJson = await sessRes.json();
if (!sessRes.ok || !sessJson.success) {
  throw new Error(`assets-upload-session failed (HTTP ${sessRes.status}): ${JSON.stringify(sessJson.errors || sessJson)}`);
}

let completionJwt = sessJson.result?.jwt;
const buckets = sessJson.result?.buckets || [];
console.log(`Upload session created — ${buckets.length} bucket(s) need uploading.`);

for (const bucket of buckets) {
  const form = new FormData();
  for (const hash of bucket) {
    const item = byHash.get(hash);
    if (!item) continue;
    form.append(hash, new File([item.buf.toString('base64')], hash, { type: item.contentType }));
  }
  const upRes = await fetch(`${CF_API}/accounts/${accountId}/workers/assets/upload?base64=true`, {
    method: 'POST',
    headers: { authorization: `Bearer ${completionJwt}` },
    body: form,
  });
  const upJson = await upRes.json();
  if (!upRes.ok || !upJson.success) {
    throw new Error(`assets/upload failed (HTTP ${upRes.status}): ${JSON.stringify(upJson.errors || upJson)}`);
  }
  if (upJson.result?.jwt) completionJwt = upJson.result.jwt;
  console.log(`Uploaded asset bucket (${bucket.length} file(s)).`);
}

// 3. Deploy Worker module + bindings + secrets + Static Assets completion JWT in one PUT
const workerSource = fs.readFileSync(WORKER_PATH, 'utf8');
const bindings = [
  { type: 'assets', name: 'ASSETS' },
  { type: 'plain_text', name: 'STORAGE_PROFILE', text: config.storage.profile },
  { type: 'plain_text', name: 'B2_BUCKET', text: config.storage.bucket },
  { type: 'plain_text', name: 'B2_ENDPOINT', text: config.storage.endpoint },
  { type: 'plain_text', name: 'B2_REGION', text: config.storage.region },
  { type: 'secret_text', name: 'OWNER_KEY_HASH', text: secrets.OWNER_KEY_HASH },
  { type: 'secret_text', name: 'B2_KEY_ID', text: secrets.B2_KEY_ID },
  { type: 'secret_text', name: 'B2_APPLICATION_KEY', text: secrets.B2_APPLICATION_KEY },
];

const metadata = {
  main_module: 'index.js',
  compatibility_date: '2026-12-01',
  bindings,
  assets: { jwt: completionJwt },
};

const deployForm = new FormData();
deployForm.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }), 'metadata.json');
deployForm.append('index.js', new File([workerSource], 'index.js', { type: 'application/javascript+module' }));

const depRes = await fetch(`${CF_API}/accounts/${accountId}/workers/scripts/${WORKER_NAME}`, {
  method: 'PUT',
  headers: authHeaders,
  body: deployForm,
});
const depJson = await depRes.json();
if (!depRes.ok || !depJson.success) {
  throw new Error(`Worker deploy failed (HTTP ${depRes.status}): ${JSON.stringify(depJson.errors || depJson)}`);
}
console.log(`Deployed Worker "${WORKER_NAME}" (id: ${depJson.result?.id || 'ok'}).`);

// 4. Ensure workers.dev route is enabled
const subRes = await fetch(`${CF_API}/accounts/${accountId}/workers/scripts/${WORKER_NAME}/subdomain`, {
  method: 'POST',
  headers: { ...authHeaders, 'content-type': 'application/json' },
  body: JSON.stringify({ enabled: true, previews_enabled: true }),
});
const subJson = await subRes.json();
if (!subRes.ok || !subJson.success) {
  console.warn(`Warning enabling workers.dev subdomain (HTTP ${subRes.status}): ${JSON.stringify(subJson.errors || subJson)}`);
}

// 5. Fetch account subdomain to print live URL
const acctSubRes = await fetch(`${CF_API}/accounts/${accountId}/workers/subdomain`, { headers: authHeaders });
const acctSubJson = await acctSubRes.json();
const subdomain = acctSubJson.result?.subdomain;
if (subdomain) {
  console.log(`\nLIVE URL: https://${WORKER_NAME}.${subdomain}.workers.dev`);
}
