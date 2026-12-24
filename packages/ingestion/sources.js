/**
 * @localify/ingestion — Source Adapters
 * - Local files & recursive folder scanning
 * - Authorized direct HTTPS audio download (with SSRF private-IP guard, timeout, & size cap)
 * - YouTube / YouTube Music canonicalizer returning SOURCE_REQUIRES_AUTHORIZED_AUDIO
 */
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  MAX_SOURCE_DOWNLOAD_BYTES,
  SUPPORTED_AUDIO_EXTENSIONS,
  canonicalizeYouTubeUrl,
} from '../contracts/index.js';

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateIp(ip) {
  const version = net.isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version === 6) {
    const low = ip.toLowerCase();
    if (low === '::' || low === '::1') return true;
    if (low.startsWith('fc') || low.startsWith('fd')) return true; // ULA
    if (low.startsWith('fe8') || low.startsWith('fe9') || low.startsWith('fea') || low.startsWith('feb')) return true; // link-local
    const v4Mapped = low.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (v4Mapped) return isPrivateIpv4(v4Mapped[1]);
    return false;
  }
  return true;
}

/**
 * Classifies an input string as a local file/folder, YouTube reference, or direct HTTPS URL.
 */
export function resolveSourceInput(input) {
  if (typeof input !== 'string' || !input.trim()) {
    return { kind: 'invalid', code: 'INVALID_SOURCE', message: 'Source path or URL is required.' };
  }
  const trimmed = input.trim();

  if (/^https?:\/\//i.test(trimmed)) {
    const yt = canonicalizeYouTubeUrl(trimmed);
    if (yt) {
      return {
        kind: 'provider_reference',
        code: 'SOURCE_REQUIRES_AUTHORIZED_AUDIO',
        message: 'YouTube/YouTube Music URLs are stored as references only. Supply an authorized local audio file or plugin.',
        canonical: yt,
      };
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { kind: 'invalid', code: 'INVALID_URL', message: 'Malformed URL.' };
    }
    if (parsed.protocol !== 'https:') {
      return {
        kind: 'invalid',
        code: 'HTTPS_REQUIRED',
        message: 'Direct remote audio URLs must use https://.',
      };
    }
    return { kind: 'https_url', url: parsed.href };
  }

  const abs = path.resolve(trimmed);
  if (!fs.existsSync(abs)) {
    return { kind: 'invalid', code: 'FILE_NOT_FOUND', message: `Path not found: ${abs}` };
  }
  const stat = fs.statSync(abs);
  if (stat.isDirectory()) return { kind: 'local_folder', path: abs };
  if (stat.isFile()) return { kind: 'local_file', path: abs };
  return { kind: 'invalid', code: 'UNSUPPORTED_PATH', message: `Unsupported path type: ${abs}` };
}

/**
 * Recursively collects supported audio files from a local file or folder.
 */
export function collectLocalAudioFiles(targetPath) {
  const abs = path.resolve(targetPath);
  const stat = fs.statSync(abs);
  if (stat.isFile()) {
    const ext = path.extname(abs).toLowerCase();
    return SUPPORTED_AUDIO_EXTENSIONS.has(ext) ? [abs] : [];
  }
  const files = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && SUPPORTED_AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        files.push(full);
      }
    }
  };
  walk(abs);
  return files;
}

/**
 * Validates that a hostname does not point at localhost, private networks, or cloud metadata IPs.
 */
export async function assertPublicHttpsUrl(rawUrl, lookupFn = dns.lookup) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw Object.assign(new Error('Direct remote URLs must use https://.'), { code: 'HTTPS_REQUIRED' });
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw Object.assign(new Error(`Blocked local hostname: ${host}`), { code: 'PRIVATE_NETWORK_BLOCKED' });
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw Object.assign(new Error(`Blocked private IP: ${host}`), { code: 'PRIVATE_NETWORK_BLOCKED' });
    }
    return parsed;
  }
  const records = await lookupFn(host, { all: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw Object.assign(new Error(`Could not resolve hostname: ${host}`), { code: 'DNS_FAILED' });
  }
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw Object.assign(new Error(`Blocked private resolved IP for ${host}: ${rec.address}`), {
        code: 'PRIVATE_NETWORK_BLOCKED',
      });
    }
  }
  return parsed;
}

/**
 * Downloads an authorized direct HTTPS audio URL to `destPath` with SSRF guard, timeout, & size limit.
 */
export async function downloadAuthorizedHttpsAudio(
  rawUrl,
  destPath,
  { maxBytes = MAX_SOURCE_DOWNLOAD_BYTES, timeoutMs = 60_000, fetchFn = fetch, lookupFn = dns.lookup } = {},
) {
  let currentUrl = rawUrl;
  let res;

  // Manually follow up to 3 redirects, re-checking SSRF on each hop
  for (let hops = 0; hops < 4; hops += 1) {
    await assertPublicHttpsUrl(currentUrl, lookupFn);
    res = await fetchFn(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      currentUrl = new URL(res.headers.get('location'), currentUrl).href;
      continue;
    }
    break;
  }

  if (!res || !res.ok) {
    throw Object.assign(new Error(`Remote download failed (HTTP ${res?.status ?? 0}).`), { code: 'DOWNLOAD_FAILED' });
  }
  const cl = Number.parseInt(res.headers.get('content-length') || '0', 10);
  if (cl > maxBytes) {
    throw Object.assign(new Error(`Remote file exceeds ${maxBytes} bytes limit.`), { code: 'SOURCE_TOO_LARGE' });
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const reader = res.body?.getReader();
  if (!reader) {
    throw Object.assign(new Error('Empty remote response body.'), { code: 'DOWNLOAD_FAILED' });
  }
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw Object.assign(new Error(`Remote stream exceeded ${maxBytes} bytes limit.`), { code: 'SOURCE_TOO_LARGE' });
    }
    chunks.push(Buffer.from(value));
  }
  fs.writeFileSync(destPath, Buffer.concat(chunks));
  return { destPath, bytes: total, contentType: res.headers.get('content-type') || null, finalUrl: currentUrl };
}
