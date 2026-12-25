#!/usr/bin/env node
/**
 * Deploys Localify Worker (apps/worker + packages/*) + Static Assets + D1 binding + secrets
 * via Cloudflare's Direct Upload REST API (zero wrangler download needed).
 * Reads .localify/config.json and .localify/secrets.env; never prints secrets.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncWebVendor } from './sync-web-vendor.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'apps', 'web', 'public');
const CF_API = 'https://api.cloudflare.com/client/v4';

const syncedCount = syncWebVendor();
console.log(`Synced ${syncedCount} browser ES module(s) into apps/web/public/vendor/.`);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.png': 'image/png',
};

// ES modules uploaded preserving exact relative import paths
const WORKER_MODULES = [
  'apps/worker/src/index.js',
  'apps/worker/src/usage.js',
  'apps/worker/src/common/http.js',
  'apps/worker/src/common/rate-limit.js',
  'apps/worker/src/db/credentials.js',
  'apps/worker/src/db/library.js',
  'apps/worker/src/storage/index.js',
  'apps/worker/src/domains/auth.js',
  'apps/worker/src/domains/usage.js',
  'apps/worker/src/platform/sw-headers.js',
  'apps/worker/src/features/auth/handlers.js',
  'apps/worker/src/features/library/handlers.js',
  'apps/worker/src/features/ingestion/handlers.js',
  'apps/worker/src/features/sync/handlers.js',
  'apps/worker/src/features/pairing/handlers.js',
  'apps/worker/src/features/export/handlers.js',
  'packages/contracts/index.js',
  'packages/auth/index.js',
  'packages/storage/index.js',
];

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
    if (entry.isDirectory()) results.push(...collectFiles(full, baseDir));
    else if (entry.isFile()) {
      const rel = `/${path.relative(baseDir, full).split(path.sep).join('/')}`;
      results.push({ path: rel, full });
    }
  }
  return results;
}

const config = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, '.localify', 'config.json'), 'utf8'));
const secrets = loadSecrets();
const workerName = config.instanceName || 'localify';
const accountId = config.cloudflare?.accountId;
const d1DatabaseId = config.cloudflare?.d1DatabaseId;
const token = secrets.CLOUDFLARE_API_TOKEN;

if (!accountId || !d1DatabaseId || !token) {
  throw new Error('Missing cloudflare.accountId, cloudflare.d1DatabaseId, or CLOUDFLARE_API_TOKEN in .localify/');
}
if (!secrets.OWNER_KEY_HASH) {
  throw new Error('Missing OWNER_KEY_HASH in .localify/secrets.env');
}

const authHeaders = { authorization: `Bearer ${token}` };

// 1. Upload Static Assets
const files = collectFiles(PUBLIC_DIR);
const manifest = {};
const byHash = new Map();
for (const f of files) {
  const buf = fs.readFileSync(f.full);
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
  const ext = path.extname(f.path).toLowerCase();
  manifest[f.path] = { hash, size: buf.byteLength };
  byHash.set(hash, { buf, contentType: MIME[ext] || 'application/octet-stream', path: f.path });
}

const sessRes = await fetch(`${CF_API}/accounts/${accountId}/workers/scripts/${workerName}/assets-upload-session`, {
  method: 'POST',
  headers: { ...authHeaders, 'content-type': 'application/json' },
  body: JSON.stringify({ manifest }),
});
const sessJson = await sessRes.json();
if (!sessRes.ok || !sessJson.success) {
  throw new Error(`assets-upload-session failed (HTTP ${sessRes.status}): ${JSON.stringify(sessJson.errors || sessJson)}`);
}

let completionJwt = sessJson.result?.jwt;
for (const bucket of sessJson.result?.buckets || []) {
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

// 2. Bind D1, Static Assets, non-secret vars, and secrets
const hardCapMiB = config.storage?.hardCapMiB ?? 9000;
const bindings = [
  { type: 'assets', name: 'ASSETS' },
  { type: 'd1', name: 'DB', id: d1DatabaseId },
  { type: 'plain_text', name: 'INSTANCE_NAME', text: workerName },
  { type: 'plain_text', name: 'STORAGE_PROFILE', text: config.storage.profile },
  { type: 'plain_text', name: 'STORAGE_HARD_CAP_MIB', text: String(hardCapMiB) },
  { type: 'plain_text', name: 'MONTHLY_WRITE_LIMIT', text: '100000' },
  { type: 'plain_text', name: 'MONTHLY_READ_LIMIT', text: '2000000' },
  { type: 'plain_text', name: 'MONTHLY_EGRESS_LIMIT_MIB', text: String(hardCapMiB * 3) },
  { type: 'secret_text', name: 'OWNER_KEY_HASH', text: secrets.OWNER_KEY_HASH },
];

if (config.storage?.profile === 'b2') {
  bindings.push(
    { type: 'plain_text', name: 'B2_BUCKET', text: config.storage.bucket },
    { type: 'plain_text', name: 'B2_ENDPOINT', text: config.storage.endpoint },
    { type: 'plain_text', name: 'B2_REGION', text: config.storage.region },
    { type: 'secret_text', name: 'B2_KEY_ID', text: secrets.B2_KEY_ID },
    { type: 'secret_text', name: 'B2_APPLICATION_KEY', text: secrets.B2_APPLICATION_KEY },
  );
} else if (config.storage?.profile === 'r2') {
  bindings.push({ type: 'r2_bucket', name: 'AUDIO_BUCKET', bucket_name: config.storage.bucket });
}

const metadata = {
  main_module: 'apps/worker/src/index.js',
  compatibility_date: '2026-12-01',
  bindings,
  assets: { jwt: completionJwt },
};

const deployForm = new FormData();
deployForm.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }), 'metadata.json');
for (const modPath of WORKER_MODULES) {
  const source = fs.readFileSync(path.join(ROOT_DIR, modPath), 'utf8');
  deployForm.append(modPath, new File([source], modPath, { type: 'application/javascript+module' }));
}

const depRes = await fetch(`${CF_API}/accounts/${accountId}/workers/scripts/${workerName}`, {
  method: 'PUT',
  headers: authHeaders,
  body: deployForm,
});
const depJson = await depRes.json();
if (!depRes.ok || !depJson.success) {
  throw new Error(`Worker deploy failed (HTTP ${depRes.status}): ${JSON.stringify(depJson.errors || depJson)}`);
}
console.log(`Deployed Worker "${workerName}" (${WORKER_MODULES.length} ES modules, ${files.length} static assets).`);

// 3. Enable workers.dev subdomain route
await fetch(`${CF_API}/accounts/${accountId}/workers/scripts/${workerName}/subdomain`, {
  method: 'POST',
  headers: { ...authHeaders, 'content-type': 'application/json' },
  body: JSON.stringify({ enabled: true, previews_enabled: true }),
});

const acctSubRes = await fetch(`${CF_API}/accounts/${accountId}/workers/subdomain`, { headers: authHeaders });
const acctSubJson = await acctSubRes.json();
if (acctSubJson.result?.subdomain) {
  console.log(`\nLIVE URL: https://${workerName}.${acctSubJson.result.subdomain}.workers.dev`);
}
