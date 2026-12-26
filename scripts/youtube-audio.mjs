#!/usr/bin/env node
/**
 * YouTube audio extractor — download a YouTube / YouTube Music link and save
 * only its audio track as a local file (mp3 by default).
 *
 * Why not a headless browser? YouTube does not expose a plain audio file in
 * the page: playback uses signed, expiring SABR/DASH stream URLs behind bot
 * checks, so intercepting them from Chromium breaks constantly. `yt-dlp` is
 * the maintained tool that tracks those changes, and `ffmpeg` (already used
 * by Localify's CLI) converts the extracted stream.
 *
 * Extractor resolution order:
 *   1. --yt-dlp <path> / $YT_DLP_PATH
 *   2. <repo>/.localify/bin/yt-dlp   (fetched by --install, gitignored)
 *   3. `yt-dlp` on PATH
 *   4. `python3 -m yt_dlp`
 *
 * Only download audio you own or have permission to download, and respect
 * YouTube's Terms of Service and copyright.
 *
 * Usage:
 *   node scripts/youtube-audio.mjs <youtube-url> [more-urls...]
 *   pnpm run yt-audio <youtube-url> --out ./downloads --format mp3
 *   pnpm run yt-audio <youtube-url> --upload [--import-playlist "Name"]
 *
 * With --upload the script also extracts title/singers/poster from the
 * video metadata, embeds them in the audio file, saves the poster next to
 * it, dry-runs, then uploads via this repo's music-cli (`import` accepts
 * local files only — never YouTube URLs — which is why the download first).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const LOCAL_YTDLP = path.join(ROOT_DIR, '.localify', 'bin', 'yt-dlp');
const FORMATS = ['mp3', 'm4a', 'opus', 'flac', 'wav', 'best'];

function parseArgs(argv) {
  const opts = {
    urls: [],
    out: null,
    format: null,
    quality: null,
    upload: false,
    poster: false,
    posterFile: null,
    title: null,
    artist: null,
    album: null,
    year: null,
    importPlaylist: null,
    playlist: false,
    overwrite: false,
    embedThumbnail: false,
    embedMetadata: true,
    cookies: null,
    cookiesFromBrowser: null,
    forceIpv4: false,
    // yt-dlp (2026+) needs a JS runtime for YouTube's challenge; we are
    // already running under Node, so default to it. --no-js-runtime opts out.
    jsRuntime: `node:${process.execPath}`,
    ytDlp: null,
    dryRun: false,
    install: false,
    update: false,
    help: false,
    extra: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = (name) => {
      const v = argv[++i];
      if (!v) throw new Error(`${name} requires a value.`);
      return v;
    };
    // pnpm/npm may pass a leading `--` through (`pnpm run yt-audio -- <url>`);
    // skip it and keep parsing our own options instead of treating the rest
    // as yt-dlp extras. A later `--` still separates verbatim yt-dlp flags.
    if (arg === '--') {
      if (i === 0) continue;
      opts.extra.push(...argv.slice(i + 1));
      break;
    }
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--out' || arg === '-o') opts.out = take(arg);
    else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length);
    else if (arg === '--format') opts.format = take(arg).toLowerCase();
    else if (arg.startsWith('--format=')) opts.format = arg.slice('--format='.length).toLowerCase();
    else if (arg === '--quality') opts.quality = take(arg);
    else if (arg.startsWith('--quality=')) opts.quality = arg.slice('--quality='.length);
    else if (arg === '--yt-dlp') opts.ytDlp = take(arg);
    else if (arg.startsWith('--yt-dlp=')) opts.ytDlp = arg.slice('--yt-dlp='.length);
    else if (arg === '--cookies') opts.cookies = take(arg);
    else if (arg.startsWith('--cookies=')) opts.cookies = arg.slice('--cookies='.length);
    else if (arg === '--force-ipv4') opts.forceIpv4 = true;
    else if (arg === '--no-js-runtime') opts.jsRuntime = null;
    else if (arg === '--js-runtime') opts.jsRuntime = take(arg);
    else if (arg.startsWith('--js-runtime=')) opts.jsRuntime = arg.slice('--js-runtime='.length);
    else if (arg === '--cookies-from-browser') opts.cookiesFromBrowser = take(arg);
    else if (arg.startsWith('--cookies-from-browser=')) opts.cookiesFromBrowser = arg.slice('--cookies-from-browser='.length);
    else if (arg === '--playlist') opts.playlist = true;
    else if (arg === '--upload') opts.upload = true;
    else if (arg === '--poster') opts.poster = true;
    else if (arg === '--poster-file') opts.posterFile = take(arg);
    else if (arg.startsWith('--poster-file=')) opts.posterFile = arg.slice('--poster-file='.length);
    else if (arg === '--title') opts.title = take(arg);
    else if (arg.startsWith('--title=')) opts.title = arg.slice('--title='.length);
    else if (arg === '--artist') opts.artist = take(arg);
    else if (arg.startsWith('--artist=')) opts.artist = arg.slice('--artist='.length);
    else if (arg === '--album') opts.album = take(arg);
    else if (arg.startsWith('--album=')) opts.album = arg.slice('--album='.length);
    else if (arg === '--year') opts.year = take(arg);
    else if (arg.startsWith('--year=')) opts.year = arg.slice('--year='.length);
    else if (arg === '--import-playlist') opts.importPlaylist = take(arg);
    else if (arg.startsWith('--import-playlist=')) opts.importPlaylist = arg.slice('--import-playlist='.length);
    else if (arg === '--overwrite') opts.overwrite = true;
    else if (arg === '--embed-thumbnail') opts.embedThumbnail = true;
    else if (arg === '--no-metadata') opts.embedMetadata = false;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--install') opts.install = true;
    else if (arg === '--update') opts.update = true;
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg} (run with --help for usage; pass yt-dlp flags after --)`);
    else opts.urls.push(arg);
  }
  if (opts.format !== null && !FORMATS.includes(opts.format)) {
    throw new Error(`--format must be one of: ${FORMATS.join(', ')} (got "${opts.format}")`);
  }
  // Standalone downloads default to mp3; Localify uploads default to m4a
  // (the format Localify stores), which also embeds cover art cleanly.
  if (!opts.format) opts.format = opts.upload ? 'm4a' : 'mp3';
  if (opts.upload && opts.format === 'best') {
    throw new Error('--upload needs a concrete --format (mp3/m4a/opus/flac/wav), not "best", so the poster/metadata can be embedded.');
  }
  if (opts.upload && opts.urls.length !== 1) {
    throw new Error('--upload takes exactly one URL (upload them one at a time).');
  }
  if ((opts.upload || opts.poster || opts.posterFile) && opts.playlist) {
    throw new Error('--upload/--poster/--poster-file cannot be combined with --playlist (single linked video only).');
  }
  if (opts.posterFile && (opts.format === 'best' || opts.format === 'wav')) {
    throw new Error('--poster-file needs an embeddable --format (mp3/m4a/opus/flac), not best/wav.');
  }
  if (opts.year !== null && !/^\d{4}$/.test(opts.year)) {
    throw new Error(`--year must be a 4-digit year (got "${opts.year}")`);
  }
  if (opts.upload && opts.dryRun) {
    throw new Error('--upload cannot be combined with --dry-run (drop --dry-run; the upload itself starts with an import dry-run).');
  }
  for (const url of opts.urls) {
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error(`Not a valid URL: ${url}`); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`URL must be http(s): ${url}`);
    }
  }
  return opts;
}

function printHelp() {
  process.stdout.write(`Extract audio from a YouTube link to a local file

Usage:
  node scripts/youtube-audio.mjs <url> [url...] [options]
  pnpm run yt-audio <url> [options]

Arguments:
  <url>...                  YouTube / YouTube Music video URL(s) (at least one)

Options:
  -o, --out <file|dir>      Output file (single URL, name ends in .mp3/.m4a/...)
                            or directory (default: ./downloads)
  --format <fmt>            mp3 (default), m4a, opus, flac, wav, or best
                            ("best" = no conversion, saves the source stream;
                            with --upload the default is m4a instead)
  --upload                  After downloading, upload to Localify via this
                            repo's music-cli import (single URL only).
                            Embeds metadata + poster into the audio, saves
                            the poster file next to it, and dry-runs first.
  --import-playlist <name>  With --upload: add the track to this playlist
                            (created by music-cli if missing)
  --poster                  Save the video poster/thumbnail as a separate
                            image file next to the audio (single URL only)
  --poster-file <image>     Use this image as the poster instead of the video
                            thumbnail: embed it into the audio (and upload it
                            with --upload). E.g. an AI-generated cover.
  --title/--artist/--album/--year
                            Metadata overrides (win over YouTube metadata;
                            for regular videos whose tags are messy labels)
  --quality <q>             yt-dlp --audio-quality: 0 = best VBR (default for
                            lossy formats), or a bitrate like 128K / 192K
  --playlist                Download every video if the URL is a playlist
                            (default: only the linked video)
  --overwrite               Overwrite an existing file (default: skip)
  --embed-thumbnail         Embed the video thumbnail as cover art
  --no-metadata             Do not embed title/artist metadata
  --force-ipv4              Force IPv4 (fixes hangs on networks with broken IPv6)
  --js-runtime <spec>       yt-dlp JS runtime spec (default: node:<this node binary>)
  --no-js-runtime           Do not pass --js-runtimes to yt-dlp
  --cookies-from-browser <browser>
                            e.g. chrome, firefox — for age-gated / bot-checked videos
  --cookies <file>          Path to a cookies.txt file instead
  --yt-dlp <path>           Path to a yt-dlp binary (or set $YT_DLP_PATH)
  --dry-run                 Print title/duration/uploader only, download nothing
  --install                 Download the standalone yt-dlp binary to
                            .localify/bin/yt-dlp (no pip needed)
  --update                  Run yt-dlp -U to update yt-dlp in place
  --help, -h                Show this help

Anything after -- is passed verbatim to yt-dlp, e.g.:
  node scripts/youtube-audio.mjs <url> -- --sleep-interval 2

Requirements: ffmpeg (+ ffprobe) on PATH for conversion — already required by Localify.
If yt-dlp is missing, run with --install, or: pipx install yt-dlp
`);
}

function runs(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return r.status === 0 ? r : null;
}

function resolveYtDlp(opts) {
  const candidates = [];
  if (opts.ytDlp) candidates.push({ cmd: path.resolve(opts.ytDlp), prefix: [], label: opts.ytDlp });
  if (process.env.YT_DLP_PATH) candidates.push({ cmd: path.resolve(process.env.YT_DLP_PATH), prefix: [], label: '$YT_DLP_PATH' });
  if (fs.existsSync(LOCAL_YTDLP)) candidates.push({ cmd: LOCAL_YTDLP, prefix: [], label: LOCAL_YTDLP });
  candidates.push({ cmd: 'yt-dlp', prefix: [], label: 'yt-dlp (PATH)' });
  candidates.push({ cmd: 'python3', prefix: ['-m', 'yt_dlp'], label: 'python3 -m yt_dlp' });
  for (const c of candidates) {
    const r = runs(c.cmd, [...c.prefix, '--version']);
    if (r) return { ...c, version: r.stdout.trim().split('\n')[0] };
  }
  return null;
}

function ytDlpMissingError() {
  return new Error(
    'yt-dlp not found. Install it with one of:\n' +
    '  node scripts/youtube-audio.mjs --install        (standalone binary, recommended)\n' +
    '  pipx install yt-dlp                              (or: pip install --user yt-dlp)\n' +
    '  sudo apt install yt-dlp                          (may lag upstream; --update fixes it)',
  );
}

async function installYtDlp() {
  const asset =
    process.platform === 'linux'
      ? (process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux')
      : process.platform === 'darwin'
        ? 'yt-dlp_macos'
        : null;
  if (!asset) {
    throw new Error(`No standalone binary for ${process.platform}/${process.arch}. Install via: pipx install yt-dlp`);
  }
  const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`;
  process.stdout.write(`Downloading ${url} ...\n`);
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}) from ${url}`);
  fs.mkdirSync(path.dirname(LOCAL_YTDLP), { recursive: true, mode: 0o700 });
  fs.writeFileSync(LOCAL_YTDLP, Buffer.from(await res.arrayBuffer()), { mode: 0o755 });
  fs.chmodSync(LOCAL_YTDLP, 0o755);
  const version = runs(LOCAL_YTDLP, ['--version'])?.stdout.trim();
  if (!version) throw new Error(`Downloaded binary at ${LOCAL_YTDLP} does not run.`);
  process.stdout.write(`Installed yt-dlp ${version} at ${LOCAL_YTDLP}\n`);
}

function checkFfmpeg() {
  const r = runs('ffmpeg', ['-version']);
  if (!r) {
    throw new Error('ffmpeg not found on PATH (needed to convert audio). Install it, e.g.: sudo apt install ffmpeg');
  }
  return r.stdout.split('\n')[0];
}

function isFileOut(out, count) {
  return count === 1 && out && /\.(mp3|m4a|opus|flac|wav|webm|ogg)$/i.test(out);
}

function ytCookieArgs(opts) {
  const args = [];
  if (opts.forceIpv4) args.push('--force-ipv4');
  if (opts.jsRuntime) args.push('--js-runtimes', opts.jsRuntime);
  if (opts.cookiesFromBrowser) args.push('--cookies-from-browser', opts.cookiesFromBrowser);
  if (opts.cookies) args.push('--cookies', path.resolve(opts.cookies));
  return args;
}

function fetchInfo(yt, opts, url) {
  const args = [...yt.prefix, '-J', ...ytCookieArgs(opts)];
  if (!opts.playlist) args.push('--no-playlist');
  args.push(url);
  // YouTube's bot checks are intermittent on a given IP; a retry often passes.
  let lastErr = '';
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const r = spawnSync(yt.cmd, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    if (r.status === 0) return JSON.parse(r.stdout);
    lastErr = (r.stderr || '').trim() || `exit ${r.status}`;
    if (attempt < 3) {
      process.stdout.write(`metadata fetch attempt ${attempt} failed, retrying…\n`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
    }
  }
  throw new Error(`yt-dlp could not read metadata for ${url}:\n${lastErr}`);
}

/** Title / singers / album / poster from a yt-dlp info dict (YouTube Music aware). */
function deriveMeta(info) {
  const joinList = (v) => (Array.isArray(v) ? v.filter(Boolean).join(', ') : null);
  const artist =
    info.artist ||
    joinList(info.artists) ||
    joinList(info.creators) ||
    info.uploader ||
    null;
  // Highest-resolution non-storyboard thumbnail (the poster).
  const thumbs = (info.thumbnails || [])
    .filter((t) => t.url && !String(t.id || '').startsWith('sb') && !/storyboard/i.test(String(t.format_note || '')));
  const poster = thumbs.length
    ? [...thumbs].sort((a, b) => (b.width || 0) - (a.width || 0))[0].url
    : info.thumbnail || null;
  return {
    title: info.track || info.title || 'Unknown title',
    artist,
    album: info.album || null,
    year: Number.isInteger(info.release_year) ? info.release_year : null,
    duration: info.duration_string || (info.duration ? `${info.duration}s` : '?'),
    posterUrl: poster,
    webpageUrl: info.webpage_url || null,
  };
}

function sanitizeFilename(name) {
  return name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 180) || 'track';
}

async function downloadPoster(meta, dir) {
  if (!meta.posterUrl) { process.stdout.write('poster: none found in metadata\n'); return null; }
  const extMatch = new URL(meta.posterUrl).pathname.match(/\.(jpe?g|png|webp)$/i);
  const posterPath = path.join(dir, `${sanitizeFilename(meta.title)}.poster${extMatch ? `.${extMatch[1].toLowerCase()}` : '.jpg'}`);
  const res = await fetch(meta.posterUrl, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`Poster download failed (HTTP ${res.status})`);
  fs.writeFileSync(posterPath, Buffer.from(await res.arrayBuffer()));
  process.stdout.write(`poster: ${posterPath}\n`);
  return posterPath;
}

/** Embed a custom poster image (square-cropped) as the audio's attached pic. */
function embedCustomPoster(audioFile, posterFile) {
  const ext = path.extname(audioFile);
  const tmp = path.join(
    path.dirname(audioFile),
    `.${path.basename(audioFile, ext)}.with-poster${ext}`,
  );
  const r = spawnSync('ffmpeg', [
    '-y', '-hide_banner',
    '-i', audioFile,
    '-i', posterFile,
    '-map', '0:a', '-map', '1:v:0', '-map_metadata', '0',
    '-c:a', 'copy', '-c:v', 'png', '-frames:v', '1',
    '-vf', 'scale=1024:1024:force_original_aspect_ratio=increase,crop=1024:1024',
    '-disposition:v:0', 'attached_pic',
    tmp,
  ], { encoding: 'utf8' });
  if (r.status !== 0 || !fs.existsSync(tmp)) {
    throw new Error(`ffmpeg could not embed poster ${posterFile}: ${(r.stderr || '').trim().split('\n').pop() || `exit ${r.status}`}`);
  }
  fs.renameSync(tmp, audioFile);
  process.stdout.write(`poster embedded: ${posterFile}\n`);
}

const MUSIC_CLI = path.join(ROOT_DIR, 'apps', 'cli', 'src', 'index.js');

function runMusicCli(args) {
  const r = spawnSync(process.execPath, [MUSIC_CLI, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) throw new Error(`music-cli ${args[0]} failed (exit ${r.status}): ${(r.stdout || '').trim() || 'see stderr above'}`);
  return JSON.parse(r.stdout);
}

/**
 * Upload a downloaded local file to Localify the way this repo prescribes:
 * doctor (paired + tracks:upload) -> import --dry-run -> import --json,
 * passing title/singers/album as overrides over the embedded tags. The
 * embedded poster is picked up by the ingestion pipeline as 512x512 WebP.
 */
function uploadToLocalify({ audioFile, meta, opts }) {
  const doctor = runMusicCli(['doctor', '--json']);
  const scopes = doctor.session?.scopes || [];
  if (!doctor.paired) throw new Error('music-cli is not paired. Run: pnpm run cli pair <instance-url> --name "YouTube Audio" --json');
  if (!scopes.includes('tracks:upload')) throw new Error(`Paired credential lacks tracks:upload scope (has: ${scopes.join(', ') || 'none'}). Re-pair with that scope.`);

  const overrides = [];
  if (meta.title) overrides.push('--title', meta.title);
  if (meta.artist) overrides.push('--artist', meta.artist);
  if (meta.album) overrides.push('--album', meta.album);
  if (meta.year) overrides.push('--year', String(meta.year));
  if (opts.importPlaylist) overrides.push('--playlist', opts.importPlaylist);

  const dry = runMusicCli(['import', audioFile, '--dry-run', '--json', ...overrides]);
  const d = dry.results?.[0];
  if (!d?.ok) throw new Error(`Import dry-run failed: ${JSON.stringify(d?.error || dry)}`);
  process.stdout.write(
    `import dry-run: title="${d.metadata.title}" artist="${d.metadata.artist || '?'}" album="${d.metadata.album || '?'}" ` +
    `artwork=${d.hasArtwork ? `${d.artworkBytes}B` : 'NONE'} audio=${d.audioBytes}B sha256=${d.audioSha256.slice(0, 12)}…\n`,
  );
  if (!d.hasArtwork) {
    process.stdout.write('WARN: no artwork embedded in the audio; track will upload without a poster (poster file was still saved locally).\n');
  }

  const done = runMusicCli(['import', audioFile, '--json', ...overrides]);
  const res = done.results?.[0];
  if (!res?.ok) throw new Error(`Import failed: ${JSON.stringify(res?.error || done)}`);
  for (const w of res.warnings || []) process.stdout.write(`WARN [${w.code}]: ${w.message}\n`);
  process.stdout.write(
    `Uploaded to Localify: "${res.track.title}" — ${res.track.artist || 'Unknown'} (id=${res.track.id}${res.dedupReusedMedia ? ', dedup-reused media' : ''})\n`,
  );
  return res.track;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { printHelp(); return; }
  if (opts.install) { await installYtDlp(); if (opts.urls.length === 0) return; }
  if (opts.urls.length === 0 && !opts.update) throw new Error('Give at least one YouTube URL. Run with --help for usage.');

  const yt = resolveYtDlp(opts);
  if (!yt) throw ytDlpMissingError();

  if (opts.update) {
    const r = spawnSync(yt.cmd, [...yt.prefix, '-U'], { stdio: 'inherit' });
    process.exit(r.status ?? 1);
  }

  let ffmpegVersion = null;
  if (opts.format !== 'best') ffmpegVersion = checkFfmpeg();

  const fileOut = isFileOut(opts.out, opts.urls.length);
  const outPath = opts.out ? path.resolve(opts.out) : path.join(process.cwd(), 'downloads');
  let template = fileOut ? outPath : path.join(outPath, '%(title)s.%(ext)s');

  process.stdout.write(`yt-dlp: ${yt.version} (${yt.label})\n`);
  if (ffmpegVersion) process.stdout.write(`ffmpeg: ${ffmpegVersion}\n`);
  process.stdout.write(`format: ${opts.format}${opts.quality ? ` @ ${opts.quality}` : ''} -> ${template}\n`);

  if (opts.dryRun) {
    for (const url of opts.urls) {
      const meta = deriveMeta(fetchInfo(yt, opts, url));
      process.stdout.write(
        `- title="${meta.title}" artist="${meta.artist || '?'}" album="${meta.album || '?'}" duration=${meta.duration}\n` +
        `  poster: ${meta.posterUrl || 'none'}\n  url: ${meta.webpageUrl || url}\n`,
      );
    }
    return;
  }

  // Single-track modes (--upload / --poster / --poster-file): read metadata
  // first so output path, embedded tags, poster, and upload overrides agree.
  let meta = null;
  let audioFile = null;
  let posterPath = null;
  if (opts.upload || opts.poster || opts.posterFile) {
    meta = deriveMeta(fetchInfo(yt, opts, opts.urls[0]));
    if (opts.title) meta.title = opts.title;
    if (opts.artist) meta.artist = opts.artist;
    if (opts.album) meta.album = opts.album;
    if (opts.year) meta.year = Number(opts.year);
    audioFile = fileOut
      ? outPath.replace(/\.[^.]+$/, `.${opts.format}`)
      : path.join(outPath, `${sanitizeFilename(meta.artist ? `${meta.artist} - ${meta.title}` : meta.title)}.${opts.format}`);
    template = audioFile;
    if (opts.upload && !opts.posterFile) opts.embedThumbnail = true;
    process.stdout.write(
      `title: ${meta.title}\nsingers: ${meta.artist || '?'}\nalbum: ${meta.album || '?'}\nduration: ${meta.duration}\nposter: ${opts.posterFile || meta.posterUrl || 'none'}\n`,
    );
  }

  if (!opts.dryRun) fs.mkdirSync(fileOut ? path.dirname(outPath) : outPath, { recursive: true });

  if (opts.posterFile) {
    posterPath = path.resolve(opts.posterFile);
    if (!fs.existsSync(posterPath)) throw new Error(`--poster-file not found: ${posterPath}`);
  } else if (meta && (opts.upload || opts.poster)) {
    try {
      posterPath = await downloadPoster(meta, path.dirname(audioFile));
    } catch (err) {
      // Embedded-thumbnail upload can still succeed without the sidecar file.
      process.stdout.write(`WARN: poster file not saved (${err.message})\n`);
    }
  }

  const args = [...yt.prefix];
  if (!opts.playlist) args.push('--no-playlist');
  args.push('--continue', '--newline');
  if (!opts.overwrite) args.push('--no-overwrite');
  if (opts.format !== 'best') {
    args.push('-x', '--audio-format', opts.format);
    // Lossless formats ignore quality; lossy defaults to best VBR (0).
    if (!['wav', 'flac'].includes(opts.format)) args.push('--audio-quality', opts.quality || '0');
    else if (opts.quality) args.push('--audio-quality', opts.quality);
  }
  if (opts.embedMetadata && opts.format !== 'best') args.push('--embed-metadata');
  if (opts.embedThumbnail && ['mp3', 'm4a', 'opus', 'flac'].includes(opts.format)) args.push('--embed-thumbnail');
  args.push(...ytCookieArgs(opts));
  args.push('-o', template, '--print', 'after_move:Saved to %(filepath)s', ...opts.urls, ...opts.extra);

  // Each yt-dlp run re-extracts the player response and can independently
  // hit YouTube's intermittent bot-check; retry (partial files resume).
  let status = 1;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const r = spawnSync(yt.cmd, args, { stdio: 'inherit' });
    if (r.error) throw r.error;
    status = r.status ?? 1;
    if (status === 0) break;
    if (attempt < 4) {
      process.stdout.write(`download attempt ${attempt} failed, retrying…\n`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
    }
  }
  if (status !== 0) process.exit(status);

  if (opts.posterFile) {
    if (!fs.existsSync(audioFile)) throw new Error(`Expected downloaded audio at ${audioFile}, but it is missing.`);
    embedCustomPoster(audioFile, posterPath);
  }

  if (opts.upload) {
    if (!fs.existsSync(audioFile)) throw new Error(`Expected downloaded audio at ${audioFile}, but it is missing.`);
    const track = uploadToLocalify({ audioFile, meta, opts });
    process.stdout.write(`audio: ${audioFile}\n`);
    if (posterPath) process.stdout.write(`poster: ${posterPath}\n`);
    process.stdout.write(`Localify track id: ${track.id}\n`);
  }
}

main().catch((err) => {
  process.stderr.write(`YouTube audio failed: ${err?.message || String(err)}\n`);
  process.exit(1);
});
