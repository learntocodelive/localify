#!/usr/bin/env node
/**
 * Localify Backup CLI — downloads a portable JSON backup (`version: 1`) from `/api/v1/export`
 * and optionally mirrors referenced audio/artwork blobs when `--with-media` is passed.
 *
 * Authentication (in order, never printing or logging secrets):
 *   1. Saved `music-cli` credential if scoped `admin` (matching `--url` when supplied)
 *   2. Owner recovery key read from stdin (when piped)
 *   3. `OWNER_RECOVERY_KEY` in `.localify/secrets.env`
 *
 * Usage:
 *   pnpm run backup [--out <dir>] [--with-media] [--url <url>]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const SECRETS_PATH = path.join(ROOT_DIR, '.localify', 'secrets.env');
const CONFIG_PATH = path.join(ROOT_DIR, '.localify', 'config.json');

function parseArgs(argv) {
  const opts = { out: null, withMedia: false, url: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--with-media') opts.withMedia = true;
    else if (arg === '--out') {
      opts.out = argv[++i];
      if (!opts.out) throw new Error('--out requires a directory path.');
    } else if (arg.startsWith('--out=')) {
      opts.out = arg.slice('--out='.length);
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
  process.stdout.write(`Localify Backup CLI

Usage:
  pnpm run backup [--out <dir>] [--with-media] [--url <url>]

Options:
  --out <dir>    Output directory (default: ./backups/localify-backup-<timestamp>)
  --with-media   Also download referenced audio (media/) and cover art (artwork/) blobs
  --url <url>    Target Localify instance URL (defaults to saved CLI credential URL or LOCALIFY_URL)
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
    body: JSON.stringify({ recoveryKey, deviceName: 'Localify Backup Script' }),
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

function defaultBackupDir() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return path.join(ROOT_DIR, 'backups', `localify-backup-${stamp}`);
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function writeFileSecure(filePath, data) {
  fs.writeFileSync(filePath, data, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
}

async function downloadBlob({ baseUrl, authHeaders, apiPath, outPath, expectedSha256, expectedBytes }) {
  if (fs.existsSync(outPath)) {
    const existing = fs.readFileSync(outPath);
    if (
      (!expectedBytes || existing.byteLength === Number(expectedBytes)) &&
      (!expectedSha256 || sha256Hex(existing) === String(expectedSha256).toLowerCase())
    ) {
      return { status: 'skipped', bytes: existing.byteLength };
    }
  }

  const res = await fetch(`${baseUrl}${apiPath}`, { headers: authHeaders });
  if (!res.ok) {
    return { status: 'missing', httpStatus: res.status, bytes: 0 };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (expectedSha256) {
    const actual = sha256Hex(buf);
    if (actual !== String(expectedSha256).toLowerCase()) {
      throw new Error(`SHA-256 mismatch downloading ${apiPath} (expected ${expectedSha256}, got ${actual}).`);
    }
  }
  writeFileSecure(outPath, buf);
  return { status: 'downloaded', bytes: buf.byteLength };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const cliCreds = loadCliCredentials();
  const baseUrl = (opts.url ? String(opts.url).replace(/\/+$/, '') : resolveDefaultUrl(cliCreds));
  if (!baseUrl) {
    throw new Error('Missing instance URL. Pass --url https://<your-instance> or set LOCALIFY_URL.');
  }

  const outDir = path.resolve(opts.out || defaultBackupDir());
  const session = await openAuthSession(baseUrl, cliCreds);

  try {
    const res = await fetch(`${baseUrl}/api/v1/export`, { headers: session.headers });
    if (!res.ok) {
      throw new Error(`Export failed (HTTP ${res.status}). Admin scope is required.`);
    }
    const backup = await res.json();
    if (backup?.version !== 1) {
      throw new Error(`Unexpected backup format version: ${String(backup?.version)}`);
    }

    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(outDir, 0o700);
    } catch {
      // ignore
    }

    const jsonPath = path.join(outDir, 'backup.json');
    writeFileSecure(jsonPath, `${JSON.stringify(backup, null, 2)}\n`);

    const summary = {
      outDir,
      backupFile: jsonPath,
      version: backup.version,
      media: backup.media?.length || 0,
      artwork: backup.artwork?.length || 0,
      tracks: backup.tracks?.length || 0,
      playlists: backup.playlists?.length || 0,
      playlistItems: backup.playlistItems?.length || 0,
    };

    if (opts.withMedia) {
      const mediaDir = path.join(outDir, 'media');
      const artDir = path.join(outDir, 'artwork');
      fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(artDir, { recursive: true, mode: 0o700 });

      let mediaDownloaded = 0;
      let mediaSkipped = 0;
      let mediaMissing = 0;
      let mediaBytes = 0;
      for (const m of backup.media || []) {
        if (m.state && m.state !== 'active') continue;
        const r = await downloadBlob({
          baseUrl,
          authHeaders: session.headers,
          apiPath: `/api/v1/media/${encodeURIComponent(m.id)}`,
          outPath: path.join(mediaDir, `${m.id}.m4a`),
          expectedSha256: m.sha256,
          expectedBytes: m.bytes,
        });
        if (r.status === 'downloaded') {
          mediaDownloaded += 1;
          mediaBytes += r.bytes;
        } else if (r.status === 'skipped') {
          mediaSkipped += 1;
          mediaBytes += r.bytes;
        } else {
          mediaMissing += 1;
        }
      }

      let artDownloaded = 0;
      let artSkipped = 0;
      let artMissing = 0;
      let artBytes = 0;
      for (const a of backup.artwork || []) {
        const r = await downloadBlob({
          baseUrl,
          authHeaders: session.headers,
          apiPath: `/api/v1/artwork/${encodeURIComponent(a.id)}`,
          outPath: path.join(artDir, `${a.id}.webp`),
          expectedSha256: a.sha256,
          expectedBytes: a.bytes,
        });
        if (r.status === 'downloaded') {
          artDownloaded += 1;
          artBytes += r.bytes;
        } else if (r.status === 'skipped') {
          artSkipped += 1;
          artBytes += r.bytes;
        } else {
          artMissing += 1;
        }
      }

      summary.blobs = {
        mediaDownloaded,
        mediaSkipped,
        mediaMissing,
        mediaBytes,
        artDownloaded,
        artSkipped,
        artMissing,
        artBytes,
      };
    }

    process.stdout.write(`Backup saved to ${summary.backupFile} (mode 0600)\n`);
    process.stdout.write(
      `  media: ${summary.media}, artwork: ${summary.artwork}, tracks: ${summary.tracks}, playlists: ${summary.playlists}, playlistItems: ${summary.playlistItems}\n`,
    );
    if (summary.blobs) {
      const b = summary.blobs;
      process.stdout.write(
        `  media blobs: ${b.mediaDownloaded} downloaded, ${b.mediaSkipped} cached, ${b.mediaMissing} missing (${b.mediaBytes} bytes)\n`,
      );
      process.stdout.write(
        `  artwork blobs: ${b.artDownloaded} downloaded, ${b.artSkipped} cached, ${b.artMissing} missing (${b.artBytes} bytes)\n`,
      );
    }
  } finally {
    await session.close();
  }
}

main().catch((err) => {
  process.stderr.write(`Backup failed: ${err?.message || String(err)}\n`);
  process.exit(1);
});
