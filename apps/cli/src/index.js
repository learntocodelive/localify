#!/usr/bin/env node
/**
 * music-cli — Zero-dependency Node 20+ ESM CLI for Localify.
 * Supports --json on every command with structured error codes and exit codes:
 *   0: ok | 1: generic error | 2: usage error | 3: auth/scope error | 4: source/policy error
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_AGENT_SCOPES,
  MAX_ARTWORK_BYTES,
  computeFractionalSortKey,
  isValidUuid,
  isValidWebpHeader,
} from '../../../packages/contracts/index.js';
import {
  collectLocalAudioFiles,
  extractCoverWebp,
  importSingleTrack,
  resolveSourceInput,
} from '../../../packages/ingestion/index.js';
import {
  CliError,
  EXIT_CODES,
  apiRequest,
  exitCodeForError,
  fetchAllLibrary,
  unwrapApiResponse,
} from './api.js';
import {
  clearCredentials,
  getConfigDir,
  getCredentialsPath,
  inspectCredentialsFile,
  loadCredentials,
  loadJournal,
  redactToken,
  removeJournalEntry,
  saveCredentials,
  saveJournal,
  upsertJournalEntry,
} from './config.js';

// ── Arg Parsing ───────────────────────────────────────────────────────────────

const BOOLEAN_FLAGS = new Set(['json', 'dry-run', 'help', 'clear', 'no-normalize', 'untagged']);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        flags[key] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
          flags[key] = argv[i + 1];
          i += 1;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, flags };
}

function requireCreds() {
  const creds = loadCredentials();
  if (!creds) {
    throw new CliError(
      'NOT_PAIRED',
      `No saved credentials found at ${getCredentialsPath()}. Run "music-cli pair <url>" first.`,
      EXIT_CODES.AUTH,
    );
  }
  return creds;
}

function parseOptNumber(val, name, { int = false, min = -Infinity, max = Infinity } = {}) {
  if (val === undefined || val === null || val === true) return undefined;
  const n = int ? Number.parseInt(String(val), 10) : Number(val);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new CliError('INVALID_ARGUMENT', `--${name} must be a valid number between ${min} and ${max}.`, EXIT_CODES.USAGE);
  }
  return n;
}

function parseMoodsCsv(raw) {
  if (typeof raw !== 'string') return undefined;
  const list = raw
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean)
    .slice(0, 12);
  return list.length > 0 ? list : [];
}

function parseTrackOverrides(flags) {
  const overrides = {};
  for (const field of ['title', 'artist', 'album', 'genre']) {
    if (typeof flags[field] === 'string') overrides[field] = flags[field];
  }
  if (typeof flags['album-artist'] === 'string') overrides.albumArtist = flags['album-artist'];
  if (flags.year !== undefined) overrides.year = parseOptNumber(flags.year, 'year', { int: true, min: 1850, max: 2200 });
  if (flags.bpm !== undefined) overrides.bpm = parseOptNumber(flags.bpm, 'bpm', { min: 1, max: 400 });
  if (flags.energy !== undefined) overrides.energy = parseOptNumber(flags.energy, 'energy', { min: 0, max: 1 });
  if (typeof flags.moods === 'string') overrides.moods = parseMoodsCsv(flags.moods);
  return overrides;
}

function loadArtworkWebpBuffer(artworkPath) {
  const resolvedPath = path.resolve(artworkPath);
  if (!fs.existsSync(resolvedPath)) {
    throw new CliError('FILE_NOT_FOUND', `Artwork file not found: ${artworkPath}`, EXIT_CODES.ERROR);
  }
  const stat = fs.statSync(resolvedPath);
  if (!stat.isFile()) {
    throw new CliError('FILE_NOT_FOUND', `Artwork path is not a file: ${artworkPath}`, EXIT_CODES.ERROR);
  }

  // First try ffmpeg 512x512 square-crop conversion (guarantees canonical dimensions).
  // Fall back to raw WebP only if it is already valid and <= MAX_ARTWORK_BYTES (e.g. when ffmpeg lacks libwebp).
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localify-art-'));
  try {
    const artOut = path.join(tmpDir, 'cover.webp');
    let converted = null;
    try {
      converted = extractCoverWebp(resolvedPath, artOut);
    } catch {
      converted = null;
    }
    if (converted) {
      const buf = fs.readFileSync(converted.outputPath);
      if (buf.byteLength > MAX_ARTWORK_BYTES) {
        throw new CliError('PAYLOAD_TOO_LARGE', `Artwork exceeds 2 MiB limit (${buf.byteLength} bytes).`, EXIT_CODES.ERROR);
      }
      return buf;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  if (stat.size > 0 && stat.size <= MAX_ARTWORK_BYTES) {
    const existingBuf = fs.readFileSync(resolvedPath);
    if (isValidWebpHeader(existingBuf)) {
      return existingBuf;
    }
  }

  throw new CliError(
    'ARTWORK_CONVERT_FAILED',
    `Could not convert artwork to 512x512 WebP: ${artworkPath} (ensure ffmpeg with libwebp is installed, or pass a WebP <= 2 MiB).`,
    EXIT_CODES.ERROR,
  );
}

function parseMoodList(track) {
  if (Array.isArray(track?.moods)) return track.moods;
  if (typeof track?.mood_json === 'string' && track.mood_json.trim()) {
    try {
      const parsed = JSON.parse(track.mood_json);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function out(payload, jsonMode, humanLines) {
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  if (typeof humanLines === 'function') {
    humanLines(payload);
  } else if (typeof humanLines === 'string') {
    process.stdout.write(`${humanLines}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  }
}

async function resolvePlaylist(creds, idOrName, { createIfMissing = false, description = null } = {}) {
  const target = String(idOrName || '').trim();
  if (!target) {
    throw new CliError('INVALID_ARGUMENT', 'Playlist ID or name is required.', EXIT_CODES.USAGE);
  }
  const res = unwrapApiResponse(
    await apiRequest(creds.url, '/api/v1/playlists', { token: creds.token }),
    'Failed to list playlists',
  );
  const list = res.playlists || [];
  if (isValidUuid(target)) {
    const exact = list.find((p) => p.id === target);
    if (exact) return exact;
    throw new CliError('NOT_FOUND', `Playlist not found: ${target}`, EXIT_CODES.ERROR);
  }
  const lower = target.toLowerCase();
  const byName = list.find((p) => String(p.name || '').trim().toLowerCase() === lower);
  if (byName) return byName;
  if (createIfMissing) {
    const created = unwrapApiResponse(
      await apiRequest(creds.url, '/api/v1/playlists', {
        method: 'POST',
        token: creds.token,
        body: { name: target, description },
      }),
      'Failed to create playlist',
    );
    return created.playlist;
  }
  throw new CliError('NOT_FOUND', `Playlist not found: ${target}`, EXIT_CODES.ERROR);
}

// ── Commands ──────────────────────────────────────────────────────────────────

function checkFfmpegAvailability() {
  const probe = (bin) => {
    try {
      const r = spawnSync(bin, ['-version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      if (r.status !== 0) return null;
      return (r.stdout || '').split(/\r?\n/)[0]?.trim() || 'available';
    } catch {
      return null;
    }
  };
  const ffmpeg = probe('ffmpeg');
  const ffprobe = probe('ffprobe');
  return { ffmpeg: Boolean(ffmpeg), ffprobe: Boolean(ffprobe), ffmpegVersion: ffmpeg, ffprobeVersion: ffprobe };
}

async function cmdDoctor(flags) {
  const ffmpeg = checkFfmpegAvailability();
  const credFile = inspectCredentialsFile();
  const creds = loadCredentials();
  const journalCount = loadJournal().length;

  const report = {
    ok: true,
    node: process.version,
    configDir: getConfigDir(),
    credentialsFile: credFile,
    pendingJournalUploads: journalCount,
    ffmpeg,
    paired: Boolean(creds),
    instance: creds ? { url: creds.url } : null,
    session: null,
    health: null,
    warnings: [],
  };

  if (!ffmpeg.ffmpeg || !ffmpeg.ffprobe) {
    report.warnings.push('ffmpeg/ffprobe not found on PATH; audio import will fail until installed.');
  }
  if (credFile.exists && !credFile.secure) {
    report.warnings.push(`Credentials file permissions (${credFile.mode}) are too broad; expected 0600.`);
  }

  if (creds) {
    try {
      const hRes = await apiRequest(creds.url, '/api/v1/health');
      report.health = hRes.data;
      if (!hRes.ok || !hRes.data?.ok) {
        report.ok = false;
        report.warnings.push(`Instance health degraded (HTTP ${hRes.status}).`);
      }
    } catch (err) {
      report.ok = false;
      report.warnings.push(err.message);
    }

    try {
      const sRes = await apiRequest(creds.url, '/api/v1/auth/session', { token: creds.token });
      if (sRes.ok) {
        report.session = {
          id: sRes.data.session?.id,
          name: sRes.data.session?.name,
          kind: sRes.data.session?.kind,
          scopes: sRes.data.session?.scopes || [],
          expiresAt: sRes.data.session?.expiresAt,
          libraryId: sRes.data.libraryId,
        };
      } else {
        report.ok = false;
        report.warnings.push(`Stored credential rejected (HTTP ${sRes.status}). Run "music-cli pair <url>" again.`);
      }
    } catch (err) {
      report.ok = false;
      report.warnings.push(err.message);
    }
  } else {
    report.warnings.push('Not paired yet. Run "music-cli pair <url>" to authorize this CLI.');
  }

  out(report, flags.json, (r) => {
    const lines = [
      `Node: ${r.node}`,
      `FFmpeg: ${r.ffmpeg.ffmpeg ? 'ok' : 'MISSING'} | ffprobe: ${r.ffmpeg.ffprobe ? 'ok' : 'MISSING'}`,
      `Credentials: ${r.credentialsFile.exists ? `${r.credentialsFile.path} (mode ${r.credentialsFile.mode})` : 'not paired'}`,
      `Pending journal uploads: ${r.pendingJournalUploads}`,
    ];
    if (r.instance?.url) lines.push(`Instance: ${r.instance.url}`);
    if (r.session) {
      lines.push(`Session: ${r.session.name} (${r.session.kind}) — scopes: ${r.session.scopes.join(', ')}`);
    }
    for (const w of r.warnings) lines.push(`WARN: ${w}`);
    process.stdout.write(`${lines.join('\n')}\n`);
  });
}

async function cmdPair(positionals, flags) {
  const rawUrl = positionals[0];
  if (!rawUrl) {
    throw new CliError('USAGE', 'Usage: music-cli pair <url> [--name <label>] [--scopes <csv>] [--timeout-sec <n>]', EXIT_CODES.USAGE);
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new CliError('INVALID_URL', `Invalid instance URL: ${rawUrl}`, EXIT_CODES.USAGE);
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new CliError('INVALID_URL', 'URL must use https:// (or http:// for local testing).', EXIT_CODES.USAGE);
  }

  const baseUrl = parsedUrl.origin;
  const deviceName = typeof flags.name === 'string' && flags.name.trim() ? flags.name.trim() : 'Localify CLI';
  const requestedScopes = typeof flags.scopes === 'string'
    ? flags.scopes.split(',').map((s) => s.trim()).filter(Boolean)
    : [...DEFAULT_AGENT_SCOPES];
  const timeoutSec = parseOptNumber(flags['timeout-sec'], 'timeout-sec', { int: true, min: 5, max: 300 }) ?? 300;

  const created = unwrapApiResponse(
    await apiRequest(baseUrl, '/api/v1/pairings', {
      method: 'POST',
      body: { deviceName, requestedScopes },
    }),
    'Failed to initiate pairing',
  );

  // Print user instructions to stderr in --json mode so stdout stays clean JSON
  const promptStream = flags.json ? process.stderr : process.stdout;
  promptStream.write(
    [
      `Pairing code: ${created.userCode}`,
      `Open in browser: ${created.verificationUrl}`,
      `Requested scopes: ${created.requestedScopes.join(', ')}`,
      `Waiting up to ${timeoutSec}s for owner approval…`,
      '',
    ].join('\n'),
  );

  const deadline = Math.min(Date.now() + timeoutSec * 1000, Number(created.expiresAt) || Infinity);
  while (Date.now() < deadline) {
    await sleep(1500);
    const pollRes = await apiRequest(baseUrl, `/api/v1/pairings/${encodeURIComponent(created.pairingId)}/exchange`, {
      method: 'POST',
      body: { deviceSecret: created.deviceSecret },
    });
    if (pollRes.status === 202) continue;
    if (pollRes.ok && pollRes.data?.status === 'approved' && pollRes.data?.token) {
      const savedPath = saveCredentials({
        url: baseUrl,
        token: pollRes.data.token,
        credential: pollRes.data.credential,
      });
      const result = {
        ok: true,
        paired: true,
        url: baseUrl,
        credentialsPath: savedPath,
        credential: pollRes.data.credential,
      };
      out(result, flags.json, () => {
        process.stdout.write(
          `Paired as "${pollRes.data.credential?.name}" with scopes: ${(pollRes.data.credential?.scopes || []).join(', ')}\nSaved credentials to ${savedPath} (mode 0600).\n`,
        );
      });
      return;
    }
    unwrapApiResponse(pollRes, 'Pairing exchange failed');
  }

  throw new CliError('PAIRING_TIMEOUT', 'Timed out waiting for owner approval.', EXIT_CODES.ERROR);
}

async function cmdImport(positionals, flags) {
  const source = positionals[0];
  if (!source) {
    throw new CliError(
      'USAGE',
      'Usage: music-cli import <source> [--playlist <nameOrId>] [--dry-run] [--title ...] [--artist ...] [--album ...] [--genre ...] [--year ...] [--moods a,b] [--bpm ...] [--energy ...]',
      EXIT_CODES.USAGE,
    );
  }

  const dryRun = Boolean(flags['dry-run']);
  const normalizeLoudness = !flags['no-normalize'];
  const overrides = parseTrackOverrides(flags);

  const resolved = resolveSourceInput(source);
  if (resolved.kind === 'provider_reference') {
    throw new CliError(resolved.code, resolved.message, EXIT_CODES.POLICY, { canonical: resolved.canonical });
  }
  if (resolved.kind === 'invalid') {
    throw new CliError(resolved.code, resolved.message, exitCodeForError(resolved.code));
  }

  let creds = null;
  let playlistId = null;
  if (!dryRun) {
    creds = requireCreds();
    if (typeof flags.playlist === 'string' && flags.playlist.trim()) {
      const pl = await resolvePlaylist(creds, flags.playlist, { createIfMissing: true });
      playlistId = pl.id;
    }
  }

  const targets = resolved.kind === 'local_folder' ? collectLocalAudioFiles(resolved.path) : [source];
  if (targets.length === 0) {
    throw new CliError('NO_AUDIO_FILES', `No supported audio files found at: ${source}`, EXIT_CODES.ERROR);
  }

  const results = [];
  let failed = 0;
  for (const target of targets) {
    const journalId = dryRun ? null : crypto.randomUUID();
    if (!dryRun) {
      upsertJournalEntry({
        id: journalId,
        source: target,
        baseUrl: creds.url,
        playlistId,
        overrides,
        normalizeLoudness,
        state: 'pending',
      });
    }

    const res = await importSingleTrack({
      source: target,
      baseUrl: creds?.url || 'http://dry-run.invalid',
      auth: creds ? { token: creds.token } : {},
      playlistId,
      overrides: targets.length === 1 ? overrides : { ...overrides, title: undefined },
      dryRun,
      normalizeLoudness,
    });

    if (res.ok) {
      if (journalId) removeJournalEntry(journalId);
      results.push({ source: target, ...res });
    } else {
      failed += 1;
      const errCode = res.code || res.error?.code || 'IMPORT_FAILED';
      const errMsg = res.message || res.error?.message || 'Import failed.';
      if (res.status === 401 || res.status === 403) {
        if (journalId) removeJournalEntry(journalId);
        throw new CliError(errCode, errMsg, EXIT_CODES.AUTH);
      }
      if (exitCodeForError(errCode, res.status) === EXIT_CODES.POLICY) {
        if (journalId) removeJournalEntry(journalId);
        throw new CliError(errCode, errMsg, EXIT_CODES.POLICY, res.canonical ? { canonical: res.canonical } : undefined);
      }
      if (journalId) {
        upsertJournalEntry({
          id: journalId,
          source: target,
          baseUrl: creds.url,
          playlistId,
          overrides: targets.length === 1 ? overrides : { ...overrides, title: undefined },
          normalizeLoudness,
          state: 'failed',
          lastError: redactToken(errMsg, creds?.token),
        });
      }
      results.push({ source: target, ok: false, error: { code: errCode, message: errMsg, status: res.status } });
    }
  }

  const summary = {
    ok: failed === 0,
    dryRun,
    total: targets.length,
    succeeded: targets.length - failed,
    failed,
    playlistId,
    results,
  };

  out(summary, flags.json, (s) => {
    for (const r of s.results) {
      if (r.ok && s.dryRun) {
        process.stdout.write(`[DRY-RUN] ${r.metadata.title} (${r.audioBytes} bytes, sha256=${r.audioSha256.slice(0, 12)}…)\n`);
      } else if (r.ok) {
        process.stdout.write(`[OK] ${r.track.title} (id=${r.track.id}${r.dedupReusedMedia ? ', dedup-reused' : ''})\n`);
        for (const w of r.warnings || []) {
          process.stdout.write(`  WARN [${w.code}]: ${w.message}\n`);
        }
      } else {
        process.stdout.write(`[FAIL] ${r.source}: ${r.error.message}\n`);
      }
    }
  });

  if (failed > 0) process.exitCode = EXIT_CODES.ERROR;
}

async function cmdSearch(positionals, flags) {
  const query = positionals.join(' ').trim();
  if (!query) {
    throw new CliError('USAGE', 'Usage: music-cli search <query>', EXIT_CODES.USAGE);
  }
  const creds = requireCreds();
  const lib = await fetchAllLibrary(creds);
  const q = query.toLowerCase();
  const matches = lib.tracks.filter((t) => {
    const hay = [t.title, t.artist, t.album, t.genre, parseMoodList(t).join(' ')].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q);
  });

  out({ ok: true, query, count: matches.length, tracks: matches }, flags.json, (r) => {
    if (r.count === 0) {
      process.stdout.write(`No tracks matching "${r.query}".\n`);
      return;
    }
    for (const t of r.tracks) {
      process.stdout.write(`${t.id}  ${t.title} — ${t.artist || 'Unknown'}${t.album ? ` (${t.album})` : ''} [rev ${t.revision}]\n`);
    }
  });
}

async function cmdTrack(positionals, flags) {
  const sub = positionals[0];
  const trackId = positionals[1];
  if (sub === 'list') {
    const creds = requireCreds();
    const limit = parseOptNumber(flags.limit, 'limit', { int: true, min: 1, max: 500 }) ?? 100;
    const sourceFilter = typeof flags.source === 'string' && flags.source.trim()
      ? flags.source.trim().toLowerCase()
      : null;
    const onlyUntagged = Boolean(flags.untagged);

    const lib = await fetchAllLibrary(creds);
    const filtered = lib.tracks
      .filter((t) => {
        if (sourceFilter && String(t.source_provider || '').toLowerCase() !== sourceFilter) return false;
        if (onlyUntagged) {
          const missingArtist = !String(t.artist || '').trim();
          const missingAlbum = !String(t.album || '').trim();
          const missingGenre = !String(t.genre || '').trim();
          if (!missingArtist && !missingAlbum && !missingGenre) return false;
        }
        return true;
      })
      .slice(0, limit);

    out({ ok: true, count: filtered.length, tracks: filtered }, flags.json, (r) => {
      if (r.count === 0) {
        process.stdout.write('No matching tracks.\n');
        return;
      }
      for (const t of r.tracks) {
        const src = t.source_provider ? ` src=${t.source_provider}` : '';
        process.stdout.write(
          `${t.id}  ${t.title} — ${t.artist || 'Unknown'}${t.album ? ` (${t.album})` : ''} [rev ${t.revision}${src}]\n`,
        );
      }
    });
    return;
  }

  if (sub === 'edit') {
    if (!trackId) throw new CliError('USAGE', 'Usage: music-cli track edit <id> [fields...] [--artwork <path>]', EXIT_CODES.USAGE);
    const creds = requireCreds();
    const overrides = parseTrackOverrides(flags);
    const artworkPath = typeof flags.artwork === 'string' && flags.artwork.trim() ? flags.artwork.trim() : null;
    if (Object.keys(overrides).length === 0 && !artworkPath) {
      throw new CliError(
        'USAGE',
        'Provide at least one field to update (--title, --artist, --album, --album-artist, --genre, --year, --bpm, --energy, --moods, --artwork).',
        EXIT_CODES.USAGE,
      );
    }

    // Validate and prepare artwork BEFORE issuing metadata PATCH so bad artwork never leaves a partial update.
    const webpBuf = artworkPath ? loadArtworkWebpBuffer(artworkPath) : null;

    let track = null;
    if (Object.keys(overrides).length > 0) {
      let baseRevision = parseOptNumber(flags['base-revision'], 'base-revision', { int: true, min: 1 });
      if (baseRevision === undefined) {
        const current = unwrapApiResponse(
          await apiRequest(creds.url, `/api/v1/tracks/${encodeURIComponent(trackId)}`, { token: creds.token }),
          'Failed to fetch track',
        );
        baseRevision = Number(current.track.revision);
      }
      const updated = unwrapApiResponse(
        await apiRequest(creds.url, `/api/v1/tracks/${encodeURIComponent(trackId)}`, {
          method: 'PATCH',
          token: creds.token,
          body: { baseRevision, ...overrides },
        }),
        'Failed to update track',
      );
      track = updated.track;
    }

    let artworkUpdated = false;
    let artworkId = null;
    if (webpBuf) {
      const artRes = unwrapApiResponse(
        await apiRequest(creds.url, `/api/v1/tracks/${encodeURIComponent(trackId)}/artwork`, {
          method: 'PUT',
          token: creds.token,
          headers: { 'content-type': 'image/webp' },
          rawBody: webpBuf,
        }),
        'Failed to update track artwork',
      );
      track = artRes.track;
      artworkUpdated = true;
      artworkId = artRes.artworkId;
    }

    out({ ok: true, track, artworkUpdated, ...(artworkId ? { artworkId } : {}) }, flags.json, (r) => {
      process.stdout.write(
        `Updated track ${r.track.id}: "${r.track.title}" (rev ${r.track.revision}${r.artworkUpdated ? ', artwork updated' : ''})\n`,
      );
    });
    return;
  }

  if (sub === 'delete') {
    if (!trackId) throw new CliError('USAGE', 'Usage: music-cli track delete <id>', EXIT_CODES.USAGE);
    const creds = requireCreds();
    const deleted = unwrapApiResponse(
      await apiRequest(creds.url, `/api/v1/tracks/${encodeURIComponent(trackId)}`, {
        method: 'DELETE',
        token: creds.token,
      }),
      'Failed to delete track',
    );
    out({ ok: true, ...deleted }, flags.json, () => {
      process.stdout.write(`Deleted track ${trackId}\n`);
    });
    return;
  }

  throw new CliError('USAGE', 'Usage: music-cli track <list|edit|delete> ...', EXIT_CODES.USAGE);
}

async function cmdPlaylist(positionals, flags) {
  const sub = positionals[0];
  const creds = requireCreds();

  if (sub === 'list') {
    const data = unwrapApiResponse(
      await apiRequest(creds.url, '/api/v1/playlists', { token: creds.token }),
      'Failed to list playlists',
    );
    out({ ok: true, playlists: data.playlists || [] }, flags.json, (r) => {
      if (r.playlists.length === 0) {
        process.stdout.write('No playlists.\n');
        return;
      }
      for (const p of r.playlists) {
        process.stdout.write(`${p.id}  ${p.name}${p.description ? ` — ${p.description}` : ''}\n`);
      }
    });
    return;
  }

  if (sub === 'create') {
    const name = positionals[1];
    if (!name) throw new CliError('USAGE', 'Usage: music-cli playlist create <name> [--description ...]', EXIT_CODES.USAGE);
    const description = typeof flags.description === 'string' ? flags.description : null;
    const data = unwrapApiResponse(
      await apiRequest(creds.url, '/api/v1/playlists', {
        method: 'POST',
        token: creds.token,
        body: { name, description },
      }),
      'Failed to create playlist',
    );
    out({ ok: true, playlist: data.playlist }, flags.json, (r) => {
      process.stdout.write(`Created playlist ${r.playlist.id}: "${r.playlist.name}"\n`);
    });
    return;
  }

  if (sub === 'add') {
    const plRef = positionals[1];
    const trackId = positionals[2];
    if (!plRef || !trackId) {
      throw new CliError('USAGE', 'Usage: music-cli playlist add <playlistIdOrName> <trackId>', EXIT_CODES.USAGE);
    }
    const pl = await resolvePlaylist(creds, plRef);
    const data = unwrapApiResponse(
      await apiRequest(creds.url, `/api/v1/playlists/${encodeURIComponent(pl.id)}/items`, {
        method: 'POST',
        token: creds.token,
        body: { trackId },
      }),
      'Failed to add track to playlist',
    );
    out({ ok: true, playlist: pl, item: data.item }, flags.json, (r) => {
      process.stdout.write(`Added track ${trackId} to "${r.playlist.name}" (item ${r.item.id})\n`);
    });
    return;
  }

  if (sub === 'remove') {
    const plRef = positionals[1];
    const itemId = positionals[2];
    if (!plRef || !itemId) {
      throw new CliError('USAGE', 'Usage: music-cli playlist remove <playlistIdOrName> <itemId>', EXIT_CODES.USAGE);
    }
    const pl = await resolvePlaylist(creds, plRef);
    const data = unwrapApiResponse(
      await apiRequest(creds.url, `/api/v1/playlists/${encodeURIComponent(pl.id)}/items/${encodeURIComponent(itemId)}`, {
        method: 'DELETE',
        token: creds.token,
      }),
      'Failed to remove playlist item',
    );
    out({ ok: true, ...data }, flags.json, () => {
      process.stdout.write(`Removed item ${itemId} from "${pl.name}"\n`);
    });
    return;
  }

  if (sub === 'reorder') {
    const plRef = positionals[1];
    const itemId = positionals[2];
    if (!plRef || !itemId) {
      throw new CliError(
        'USAGE',
        'Usage: music-cli playlist reorder <playlistIdOrName> <itemId> (--before <itemId> | --after <itemId> | --position <idx>)',
        EXIT_CODES.USAGE,
      );
    }
    const hasBefore = typeof flags.before === 'string';
    const hasAfter = typeof flags.after === 'string';
    const hasPos = flags.position !== undefined;
    if ([hasBefore, hasAfter, hasPos].filter(Boolean).length !== 1) {
      throw new CliError('USAGE', 'Specify exactly one of --before, --after, or --position.', EXIT_CODES.USAGE);
    }

    const pl = await resolvePlaylist(creds, plRef);
    const detail = unwrapApiResponse(
      await apiRequest(creds.url, `/api/v1/playlists/${encodeURIComponent(pl.id)}`, { token: creds.token }),
      'Failed to fetch playlist',
    );
    const items = detail.items || [];
    const target = items.find((i) => i.id === itemId);
    if (!target) {
      throw new CliError('NOT_FOUND', `Item ${itemId} not found in playlist "${pl.name}".`, EXIT_CODES.ERROR);
    }
    const others = items.filter((i) => i.id !== itemId);

    let prevKey = null;
    let nextKey = null;
    if (hasBefore) {
      const idx = others.findIndex((i) => i.id === flags.before);
      if (idx === -1) throw new CliError('NOT_FOUND', `Anchor item --before ${flags.before} not found.`, EXIT_CODES.ERROR);
      nextKey = Number(others[idx].sort_key);
      if (idx > 0) prevKey = Number(others[idx - 1].sort_key);
    } else if (hasAfter) {
      const idx = others.findIndex((i) => i.id === flags.after);
      if (idx === -1) throw new CliError('NOT_FOUND', `Anchor item --after ${flags.after} not found.`, EXIT_CODES.ERROR);
      prevKey = Number(others[idx].sort_key);
      if (idx + 1 < others.length) nextKey = Number(others[idx + 1].sort_key);
    } else {
      const pos = parseOptNumber(flags.position, 'position', { int: true, min: 0 });
      const clamped = Math.min(pos, others.length);
      if (clamped > 0) prevKey = Number(others[clamped - 1].sort_key);
      if (clamped < others.length) nextKey = Number(others[clamped].sort_key);
    }

    const sortKey = computeFractionalSortKey(prevKey, nextKey);
    const patched = unwrapApiResponse(
      await apiRequest(creds.url, `/api/v1/playlists/${encodeURIComponent(pl.id)}/items/${encodeURIComponent(itemId)}`, {
        method: 'PATCH',
        token: creds.token,
        body: { baseRevision: Number(target.revision), sortKey },
      }),
      'Failed to reorder playlist item',
    );
    out({ ok: true, playlist: pl, item: patched.item }, flags.json, (r) => {
      process.stdout.write(`Moved item ${itemId} in "${r.playlist.name}" (sortKey=${r.item.sort_key})\n`);
    });
    return;
  }

  if (sub === 'curate') {
    const name = positionals[1];
    if (!name) {
      throw new CliError(
        'USAGE',
        'Usage: music-cli playlist curate <name> [--mood ...] [--genre ...] [--artist ...] [--energy-min ...] [--energy-max ...] [--limit N] [--description ...]',
        EXIT_CODES.USAGE,
      );
    }
    const moodFilter = typeof flags.mood === 'string' ? flags.mood.trim().toLowerCase() : null;
    const genreFilter = typeof flags.genre === 'string' ? flags.genre.trim().toLowerCase() : null;
    const artistFilter = typeof flags.artist === 'string' ? flags.artist.trim().toLowerCase() : null;
    const energyMin = parseOptNumber(flags['energy-min'], 'energy-min', { min: 0, max: 1 });
    const energyMax = parseOptNumber(flags['energy-max'], 'energy-max', { min: 0, max: 1 });
    const limit = parseOptNumber(flags.limit, 'limit', { int: true, min: 1, max: 500 }) ?? 50;
    const description = typeof flags.description === 'string' ? flags.description : null;

    const lib = await fetchAllLibrary(creds);
    const matching = lib.tracks
      .filter((t) => {
        if (moodFilter) {
          const moods = parseMoodList(t).map((m) => String(m).toLowerCase());
          if (!moods.some((m) => m.includes(moodFilter))) return false;
        }
        if (genreFilter && !String(t.genre || '').toLowerCase().includes(genreFilter)) return false;
        if (artistFilter && !String(t.artist || '').toLowerCase().includes(artistFilter)) return false;
        if (energyMin !== undefined && (t.energy === null || t.energy === undefined || Number(t.energy) < energyMin)) {
          return false;
        }
        if (energyMax !== undefined && (t.energy === null || t.energy === undefined || Number(t.energy) > energyMax)) {
          return false;
        }
        return true;
      })
      .slice(0, limit);

    const pl = await resolvePlaylist(creds, name, { createIfMissing: true, description });
    const existingDetail = unwrapApiResponse(
      await apiRequest(creds.url, `/api/v1/playlists/${encodeURIComponent(pl.id)}`, { token: creds.token }),
      'Failed to inspect playlist',
    );
    const existingTrackIds = new Set((existingDetail.items || []).map((i) => i.track_id));
    const added = [];
    for (const t of matching) {
      if (existingTrackIds.has(t.id)) continue;
      const itemRes = unwrapApiResponse(
        await apiRequest(creds.url, `/api/v1/playlists/${encodeURIComponent(pl.id)}/items`, {
          method: 'POST',
          token: creds.token,
          body: { trackId: t.id },
        }),
        'Failed to add curated track',
      );
      added.push({ trackId: t.id, title: t.title, itemId: itemRes.item.id });
    }

    out({ ok: true, playlist: pl, matchedCount: matching.length, addedCount: added.length, added }, flags.json, (r) => {
      process.stdout.write(`Curated "${r.playlist.name}": matched ${r.matchedCount}, added ${r.addedCount} new track(s).\n`);
    });
    return;
  }

  throw new CliError('USAGE', 'Usage: music-cli playlist <list|create|add|remove|reorder|curate> ...', EXIT_CODES.USAGE);
}

async function cmdUploads(positionals, flags) {
  const sub = positionals[0];
  if (sub !== 'resume') {
    throw new CliError('USAGE', 'Usage: music-cli uploads resume [--clear]', EXIT_CODES.USAGE);
  }
  const entries = loadJournal();
  if (flags.clear) {
    saveJournal([]);
    out({ ok: true, resumed: 0, failed: 0, cleared: entries.length, remaining: 0 }, flags.json, (r) => {
      process.stdout.write(`Cleared ${r.cleared} journal entry(ies).\n`);
    });
    return;
  }
  if (entries.length === 0) {
    out({ ok: true, resumed: 0, failed: 0, cleared: 0, remaining: 0 }, flags.json, () => {
      process.stdout.write('No pending uploads in journal.\n');
    });
    return;
  }

  const creds = requireCreds();
  let resumed = 0;
  let failed = 0;
  let cleared = 0;
  const remaining = [];
  const results = [];

  for (const entry of entries) {
    if (!entry.source) {
      cleared += 1;
      continue;
    }
    const res = await importSingleTrack({
      source: entry.source,
      baseUrl: creds.url,
      auth: { token: creds.token },
      playlistId: entry.playlistId || null,
      overrides: entry.overrides || {},
      normalizeLoudness: entry.normalizeLoudness !== false,
    });
    if (res.ok) {
      resumed += 1;
      results.push({ id: entry.id, source: entry.source, ok: true, trackId: res.track.id });
    } else {
      failed += 1;
      const errMsg = res.message || res.error?.message || 'Resume failed.';
      const updated = { ...entry, state: 'failed', lastError: redactToken(errMsg, creds.token), updatedAt: Date.now() };
      remaining.push(updated);
      results.push({ id: entry.id, source: entry.source, ok: false, error: updated.lastError });
    }
  }
  saveJournal(remaining);

  out(
    { ok: failed === 0, resumed, failed, cleared, remaining: remaining.length, results },
    flags.json,
    (r) => {
      process.stdout.write(`Uploads resume: ${r.resumed} resumed, ${r.failed} failed, ${r.cleared} cleared, ${r.remaining} remaining.\n`);
    },
  );
  if (failed > 0) process.exitCode = EXIT_CODES.ERROR;
}

async function cmdExport(flags) {
  const creds = requireCreds();
  const scopes = Array.isArray(creds?.credential?.scopes) ? creds.credential.scopes : [];
  let payload;
  if (scopes.includes('admin')) {
    const expRes = await apiRequest(creds.url, '/api/v1/export', { token: creds.token });
    if (expRes.ok) {
      payload = expRes.data;
    } else if (expRes.status === 404 || expRes.status === 405) {
      const lib = await fetchAllLibrary(creds);
      payload = {
        exportedAt: new Date().toISOString(),
        source: creds.url,
        libraryId: lib.libraryId,
        cursor: lib.cursor,
        tracks: lib.tracks,
        playlists: lib.playlists,
        playlistItems: lib.playlistItems,
      };
    } else {
      unwrapApiResponse(expRes, 'Failed to export library');
    }
  } else {
    const lib = await fetchAllLibrary(creds);
    payload = {
      exportedAt: new Date().toISOString(),
      source: creds.url,
      libraryId: lib.libraryId,
      cursor: lib.cursor,
      partial: true,
      tracks: lib.tracks,
      playlists: lib.playlists,
      playlistItems: lib.playlistItems,
    };
  }

  if (typeof flags.out === 'string' && flags.out.trim()) {
    const outPath = path.resolve(flags.out.trim());
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    out(
      {
        ok: true,
        outPath,
        tracks: payload.tracks?.length ?? 0,
        playlists: payload.playlists?.length ?? 0,
        playlistItems: payload.playlistItems?.length ?? 0,
      },
      flags.json,
      (r) => {
        process.stdout.write(`Exported ${r.tracks} track(s) and ${r.playlists} playlist(s) to ${r.outPath}\n`);
      },
    );
    return;
  }

  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

async function cmdLogout(flags) {
  const creds = loadCredentials();
  let serverRevoked = false;
  let warning = null;
  if (creds) {
    try {
      const res = await apiRequest(creds.url, '/api/v1/auth/logout', {
        method: 'POST',
        token: creds.token,
      });
      serverRevoked = res.ok;
      if (!res.ok) warning = `Server logout returned HTTP ${res.status}; local credentials cleared.`;
    } catch (err) {
      warning = `Could not reach server (${err.message}); local credentials cleared.`;
    }
  }
  const removed = clearCredentials();
  out({ ok: true, serverRevoked, localRemoved: removed, warning }, flags.json, (r) => {
    process.stdout.write(r.localRemoved ? 'Logged out and deleted local credentials.\n' : 'No local credentials found.\n');
    if (r.warning) process.stdout.write(`WARN: ${r.warning}\n`);
  });
}

function printHelp() {
  process.stdout.write(
    [
      'music-cli — Localify Agent & Library CLI',
      '',
      'Usage: music-cli <command> [args] [--json]',
      '',
      'Commands:',
      '  doctor',
      '  pair <url> [--name <label>] [--scopes <csv>] [--timeout-sec <n>]',
      '  import <source> [--playlist <nameOrId>] [--dry-run] [--title ...] [--artist ...]',
      '         [--album ...] [--genre ...] [--year ...] [--moods a,b] [--bpm ...] [--energy ...]',
      '  search <query>',
      '  track list [--untagged] [--source <provider>] [--limit N]',
      '  track edit <id> [--title ...] [--artist ...] [--album ...] [--album-artist ...]',
      '             [--genre ...] [--year ...] [--bpm ...] [--energy ...] [--moods ...]',
      '             [--artwork <path>] [--base-revision N]',
      '  track delete <id>',
      '  playlist list',
      '  playlist create <name> [--description ...]',
      '  playlist add <playlistIdOrName> <trackId>',
      '  playlist remove <playlistIdOrName> <itemId>',
      '  playlist reorder <playlistIdOrName> <itemId> (--before <id> | --after <id> | --position <idx>)',
      '  playlist curate <name> [--mood ...] [--genre ...] [--artist ...]',
      '                  [--energy-min ...] [--energy-max ...] [--limit N] [--description ...]',
      '  uploads resume [--clear]',
      '  export [--out <path>]',
      '  logout',
      '',
      'Exit codes: 0 ok | 1 error | 2 usage | 3 auth/scope | 4 source/policy',
      '',
    ].join('\n'),
  );
}

// ── Main Dispatch ─────────────────────────────────────────────────────────────

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];
  const rest = positionals.slice(1);

  if (!cmd || flags.help || cmd === 'help') {
    printHelp();
    process.exitCode = cmd || flags.help ? EXIT_CODES.OK : EXIT_CODES.USAGE;
    return;
  }

  try {
    switch (cmd) {
      case 'doctor':
        await cmdDoctor(flags);
        break;
      case 'pair':
        await cmdPair(rest, flags);
        break;
      case 'import':
        await cmdImport(rest, flags);
        break;
      case 'search':
        await cmdSearch(rest, flags);
        break;
      case 'track':
        await cmdTrack(rest, flags);
        break;
      case 'playlist':
        await cmdPlaylist(rest, flags);
        break;
      case 'uploads':
        await cmdUploads(rest, flags);
        break;
      case 'export':
        await cmdExport(flags);
        break;
      case 'logout':
        await cmdLogout(flags);
        break;
      default:
        throw new CliError('UNKNOWN_COMMAND', `Unknown command: ${cmd}. Run "music-cli --help".`, EXIT_CODES.USAGE);
    }
  } catch (err) {
    const creds = loadCredentials();
    const code = err instanceof CliError ? err.code : 'INTERNAL_ERROR';
    const exitCode = err instanceof CliError ? err.exitCode : EXIT_CODES.ERROR;
    const message = redactToken(err?.message || String(err), creds?.token);
    const details = err instanceof CliError ? err.details : undefined;

    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, error: { code, message, ...(details ? { details } : {}) } }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`Error [${code}]: ${message}\n`);
    }
    process.exitCode = exitCode;
  }
}

await main();
