#!/usr/bin/env node
/**
 * Applies migrations/*.sql idempotently to the configured Cloudflare D1 database
 * using the Cloudflare REST API (zero wrangler download required).
 * Reads .localify/config.json and .localify/secrets.env; never prints secrets.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const MIGRATIONS_DIR = path.join(ROOT_DIR, 'migrations');
const CF_API = 'https://api.cloudflare.com/client/v4';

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

const config = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, '.localify', 'config.json'), 'utf8'));
const secrets = loadSecrets();
const accountId = config.cloudflare?.accountId;
const databaseId = config.cloudflare?.d1DatabaseId;
const token = secrets.CLOUDFLARE_API_TOKEN;

if (!accountId || !databaseId || !token) {
  throw new Error('Missing cloudflare.accountId, cloudflare.d1DatabaseId, or CLOUDFLARE_API_TOKEN in .localify/');
}

async function d1Query(sql, params = []) {
  const res = await fetch(`${CF_API}/accounts/${accountId}/d1/database/${databaseId}/query`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ sql, params }),
  });
  const json = await res.json();
  if (!res.ok || !json.success) {
    throw new Error(`D1 query failed (HTTP ${res.status}): ${JSON.stringify(json.errors || json)}`);
  }
  return json.result;
}

// 1. Ensure schema_migrations tracking table exists
await d1Query(`
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at INTEGER NOT NULL
  );
`);

const appliedRes = await d1Query(`SELECT version FROM schema_migrations ORDER BY version ASC`);
const applied = new Set((appliedRes?.[0]?.results || []).map((r) => r.version));

const files = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort();

let ran = 0;
for (const file of files) {
  if (applied.has(file)) {
    console.log(`  · Already applied: ${file}`);
    continue;
  }
  console.log(`  → Applying ${file} to D1 database "${config.cloudflare.d1DatabaseName}"...`);
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
  await d1Query(sql);
  await d1Query(`INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)`, [file, Date.now()]);
  console.log(`  ✓ Applied ${file}`);
  ran += 1;
}

const tablesRes = await d1Query(
  `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name ASC`,
);
const tables = (tablesRes?.[0]?.results || []).map((r) => r.name);
console.log(`\nD1 ready (${ran} new migration(s) applied). Tables (${tables.length}): ${tables.join(', ')}`);
