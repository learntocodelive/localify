#!/usr/bin/env node
/**
 * Localify Restore CLI — posts a portable JSON backup (`version: 1`) to
 * `POST /api/v1/admin/restore`. Supports `--dry-run` and `--with-media` checks.
 *
 * Authentication (in order, never printing or logging secrets):
 *   1. Saved `music-cli` credential if scoped `admin` (matching `--url` when supplied)
 *   2. Owner recovery key read from stdin (when piped)
 *   3. `OWNER_RECOVERY_KEY` in `.localify/secrets.env`
 *
 * Usage:
 *   pnpm run restore --from <dir-or-file> [--url <url>] [--with-media] [--dry-run]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const SECRETS_PATH = path.join(ROOT_DIR, '.localify', 'secrets.env');
const CONFIG_PATH = path.join(ROOT_DIR, '.localify', 'config.json');

function parseArgs(argv) {
  const opts = { from: null, url: null, withMedia: false, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--with-media') opts.withMedia = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--from') {
      opts.from = argv[++i];
      if (!opts.from) throw new Error('--from requires a backup directory or JSON file path.');
    } else if (arg.startsWith('--from=')) {
      opts.from = arg.slice('--from='.length);
    } else if (arg === '--url') {
      opts.url = argv[++i];
      if (!opts.url) throw new Error('--url requires an instance URL.');
    } else if (arg.startsWith('--url=')) {
      opts.url = arg.slice('--url='.length);
    } else {
      throw new Error(`Unknown option: ${arg} (run with --help for usage)`);
    }
  }
  return opts;
}

function printHelp() {
  process.stdout.write(`Localify Restore CLI

Usage:
  pnpm run restore --from <dir-or-file> [--url <url>] [--with-media] [--dry-run]

Options:
  --from <path>  Path to backup directory (containing backup.json) or backup JSON file
  --url <url>    Target Localify instance URL (defaults to saved CLI credential URL or LOCALIFY_URL)
  --with-media   Verify referenced audio/artwork blobs on target and report any missing local/remote files
  --dry-run      Validate backup file and print counts without modifying the server
  --help, -h     Show this help message
`);
}

function loadCliCredentials() {
  const cfgDir = process.env.LOCALIFY_CONFIG_DIR?.trim()
    ? path.resolve(process.env.LOCALIFY_CONFIG_DIR.trim())
    : path.join(os.homedir(), '.config', 'localify');
  const filePath = path.join(cfgDir, 'credentials.json');
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed?.url || !parsed?.token) return null;
    return parsed;
  } catch {
    return null;
  }
}

function loadSecretKeyFromFile() {
  if (!fs.existsSync(SECRETS_PATH)) return null;
  for (const line of fs.readFileSync(SECRETS_PATH, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq === -1) continue;
    const k = t.slice(0, eq).trim();
    if (k !== 'OWNER_RECOVERY_KEY') continue;
    let v = t.slice(eq + 1).trim();
    if (v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1).replace(/'\\''/g, "'");
    else if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    return v || null;
  }
  return null;
}

async function readStdinIfPiped() {
  if (process.stdin.isTTY) return null;
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text || null;
}

function extractSessionCookie(setCookieHeader) {
  if (!setCookieHeader) return null;
  const first = setCookieHeader.split(';')[0]?.trim();
  return first || null;
}

function resolveDefaultUrl(cliCreds) {
  if (cliCreds?.url) return String(cliCreds.url).replace(/\/+$/, '');
  if (process.env.LOCALIFY_URL?.trim()) return process.env.LOCALIFY_URL.trim().replace(/\/+$/, '');
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      if (cfg?.url) return String(cfg.url).replace(/\/+$/, '');
    } catch {
      // ignore
    }
  }
  return null;
}

async function openAuthSession(baseUrl, cliCreds) {
  const origin = new URL(baseUrl).origin;
  const scopes = Array.isArray(cliCreds?.credential?.scopes) ? cliCreds.credential.scopes : [];
  const cliUrlMatches =
    cliCreds?.url && String(cliCreds.url).replace(/\/+$/, '').toLowerCase() === baseUrl.toLowerCase();

  if (cliCreds && cliUrlMatches && scopes.includes('admin')) {
    return {
      headers: { authorization: `Bearer ${cliCreds.token}` },
      kind: 'bearer',
      async close() {},
    };
  }

  const recoveryKey = (await readStdinIfPiped()) || loadSecretKeyFromFile();
  if (!recoveryKey) {
    throw new Error(
      'Admin auth required. Pair an admin credential via music-cli, pipe OWNER_RECOVERY_KEY on stdin, or configure .localify/secrets.env.',
    );
  }

  const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ recoveryKey, deviceName: 'Localify Restore Script' }),
  });
  if (!loginRes.ok) {
    throw new Error(`Owner login failed (HTTP ${loginRes.status}).`);
  }
  const loginData = await loginRes.json();
  const cookie = extractSessionCookie(loginRes.headers.get('set-cookie'));
  const csrfToken = loginData?.csrfToken || '';
  if (!cookie) {
    throw new Error('Login succeeded but server did not return a session cookie.');
  }

  return {
    headers: { cookie, origin, 'x-csrf-token': csrfToken },
    kind: 'session',
    async close() {
      try {
        await fetch(`${baseUrl}/api/v1/auth/logout`, {
          method: 'POST',
          headers: { cookie, origin, 'x-csrf-token': csrfToken },
        });
      } catch {
        // best-effort logout
      }
    },
  };
}

function loadBackup(fromPath) {
  const resolved = path.resolve(fromPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Backup path not found: ${resolved}`);
  }
  const st = fs.statSync(resolved);
  const backupDir = st.isDirectory() ? resolved : path.dirname(resolved);
  const backupFile = st.isDirectory() ? path.join(resolved, 'backup.json') : resolved;
  if (!fs.existsSync(backupFile)) {
    throw new Error(`Backup JSON not found: ${backupFile}`);
  }
  const data = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
  if (!data || data.version !== 1) {
    throw new Error(`Unsupported backup format (expected version: 1 in ${backupFile}).`);
  }
  return { backupDir, backupFile, data };
}

function countLocalBlobs(backupDir, data) {
  const mediaDir = path.join(backupDir, 'media');
  const artDir = path.join(backupDir, 'artwork');
  let mediaLocal = 0;
  let artLocal = 0;
  for (const m of data.media || []) {
    if (m.state && m.state !== 'active') continue;
    if (fs.existsSync(path.join(mediaDir, `${m.id}.m4a`))) mediaLocal += 1;
  }
  for (const a of data.artwork || []) {
    if (fs.existsSync(path.join(artDir, `${a.id}.webp`))) artLocal += 1;
  }
  return { mediaLocal, artLocal };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  if (!opts.from) {
    throw new Error('Missing --from <dir-or-file>. Run with --help for usage.');
  }

  const { backupDir, backupFile, data } = loadBackup(opts.from);
  const counts = {
    media: data.media?.length || 0,
    artwork: data.artwork?.length || 0,
    tracks: data.tracks?.length || 0,
    playlists: data.playlists?.length || 0,
    playlistItems: data.playlistItems?.length || 0,
    settings: data.settings ? Object.keys(data.settings).length : 0,
  };

  if (opts.dryRun) {
    process.stdout.write(`Dry run: validated ${backupFile} (version ${data.version})\n`);
    process.stdout.write(
      `  would restore: media=${counts.media}, artwork=${counts.artwork}, tracks=${counts.tracks}, playlists=${counts.playlists}, playlistItems=${counts.playlistItems}, settings=${counts.settings}\n`,
    );
    if (opts.withMedia) {
      const local = countLocalBlobs(backupDir, data);
      process.stdout.write(`  local blobs found: media=${local.mediaLocal}/${counts.media}, artwork=${local.artLocal}/${counts.artwork}\n`);
    }
    return;
  }

  const cliCreds = loadCliCredentials();
  const baseUrl = opts.url ? String(opts.url).replace(/\/+$/, '') : resolveDefaultUrl(cliCreds);
  if (!baseUrl) {
    throw new Error('Missing instance URL. Pass --url https://<your-instance> or set LOCALIFY_URL.');
  }

  const session = await openAuthSession(baseUrl, cliCreds);
  try {
    const res = await fetch(`${baseUrl}/api/v1/admin/restore`, {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Restore failed (HTTP ${res.status}): ${errText.slice(0, 300)}`);
    }
    const result = await res.json();
    const r = result.restored || {};
    process.stdout.write(`Restore complete against ${baseUrl}\n`);
    process.stdout.write(
      `  restored: media=${r.media ?? 0}, artwork=${r.artwork ?? 0}, tracks=${r.tracks ?? 0}, playlists=${r.playlists ?? 0}, playlistItems=${r.playlistItems ?? 0}\n`,
    );

    if (opts.withMedia) {
      const local = countLocalBlobs(backupDir, data);
      let mediaPresent = 0;
      let mediaMissingRemote = 0;
      for (const m of data.media || []) {
        if (m.state && m.state !== 'active') continue;
        const head = await fetch(`${baseUrl}/api/v1/media/${encodeURIComponent(m.id)}`, {
          method: 'HEAD',
          headers: session.headers,
        });
        if (head.ok) mediaPresent += 1;
        else mediaMissingRemote += 1;
      }

      let artPresent = 0;
      let artMissingRemote = 0;
      for (const a of data.artwork || []) {
        const head = await fetch(`${baseUrl}/api/v1/artwork/${encodeURIComponent(a.id)}`, {
          method: 'HEAD',
          headers: session.headers,
        });
        if (head.ok) artPresent += 1;
        else artMissingRemote += 1;
      }

      process.stdout.write(
        `  media blobs: present=${mediaPresent}, missingRemote=${mediaMissingRemote}, localFiles=${local.mediaLocal}\n`,
      );
      process.stdout.write(
        `  artwork blobs: present=${artPresent}, missingRemote=${artMissingRemote}, localFiles=${local.artLocal}\n`,
      );
      if (mediaMissingRemote > 0 || artMissingRemote > 0) {
        process.stdout.write(
          '  note: metadata rows were restored with original IDs; copy local media/ & artwork/ objects to your storage bucket under the exported object_key paths (or re-import via music-cli) to populate missing blobs.\n',
        );
      }
    }
  } finally {
    await session.close();
  }
}

main().catch((err) => {
  process.stderr.write(`Restore failed: ${err?.message || String(err)}\n`);
  process.exit(1);
});
