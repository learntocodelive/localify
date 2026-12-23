#!/usr/bin/env node
/**
 * Local Milestone 0 test server (zero dependencies).
 * Serves prototypes/m0/public/ AND provides a Range-capable /api/v0/media/:mediaId
 * endpoint with optional simulated network latency (?delayMs=100) so you can test
 * progressive 1 MiB slice playback and offline seeking locally without cloud deploy.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRangeHeader } from '../public/range-core.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const FIXTURES_DIR = path.join(PUBLIC_DIR, 'fixtures');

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

const args = process.argv.slice(2);
const portArg = args.find((a) => a.startsWith('--port='))?.split('=')[1];
const delayArg = args.find((a) => a.startsWith('--delay-ms='))?.split('=')[1];
const PORT = Number.parseInt(process.env.PORT || portArg || '4173', 10);
const DELAY_MS = Number.parseInt(process.env.DELAY_MS || delayArg || '0', 10);

function sendRangeFile(req, res, filePath, contentType) {
  const stat = fs.statSync(filePath);
  const totalBytes = stat.size;
  const rangeHeader = req.headers.range;
  const parsed = parseRangeHeader(rangeHeader, totalBytes);

  if (parsed.kind === 'unsatisfiable') {
    res.writeHead(416, {
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes */${totalBytes}`,
      'Cache-Control': 'private, no-store',
    });
    res.end();
    return;
  }

  const isPartial = parsed.kind === 'partial';
  const start = isPartial ? parsed.start : 0;
  const end = isPartial ? parsed.end : totalBytes - 1;
  const headers = {
    'Accept-Ranges': 'bytes',
    'Content-Type': contentType,
    'Content-Length': String(end - start + 1),
    'Cache-Control': 'private, no-store',
  };
  if (isPartial) {
    headers['Content-Range'] = `bytes ${start}-${end}/${totalBytes}`;
  }

  res.writeHead(isPartial ? 206 : 200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath, { start, end }).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://localhost:${PORT}`);
  const pathname = decodeURIComponent(url.pathname);

  if (pathname === '/api/v0/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, mode: 'local-dev', delayMs: DELAY_MS }));
    return;
  }

  // Range-capable upstream audio endpoint matching Worker API shape
  const mediaMatch = pathname.match(/^\/api\/v0\/media\/([a-zA-Z0-9._-]+)$/);
  if (mediaMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const filePath = path.join(FIXTURES_DIR, `${mediaMatch[1]}.m4a`);
    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'NOT_FOUND' }));
      return;
    }
    const delay = Number.parseInt(url.searchParams.get('delayMs') || String(DELAY_MS), 10);
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    console.log(`[upstream] ${req.method} ${pathname} Range=${req.headers.range || '(none)'}`);
    sendRangeFile(req, res, filePath, 'audio/mp4');
    return;
  }

  // Static files
  let rel = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(PUBLIC_DIR, `.${rel}`);
  if (!resolved.startsWith(PUBLIC_DIR) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  const contentType = MIME[ext] || 'application/octet-stream';
  if (ext === '.m4a') {
    sendRangeFile(req, res, resolved, contentType);
    return;
  }
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': 'no-cache',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(resolved).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Localify M0 dev server listening at http://127.0.0.1:${PORT} (delay=${DELAY_MS}ms)`);
});
