/**
 * @localify/auth
 * Web Crypto authentication helpers (zero Node.js dependencies — runs identically on
 * Cloudflare Workers and Node.js 20+).
 *
 * - 256-bit owner recovery key verified against SHA-256 hex digest in constant time
 * - Opaque session & agent tokens (stored SHA-256 hashed in D1 `credentials`)
 * - __Host-session; Secure; HttpOnly; SameSite=Strict; Path=/ cookie
 * - Strict Origin + session-bound CSRF token verification for browser mutations
 * - Explicit scope checks for owner sessions vs scoped agent Bearer tokens
 */
import {
  CSRF_HEADER_NAME,
  DEV_SESSION_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
} from '../contracts/index.js';

const enc = new TextEncoder();

function toHex(buf) {
  const bytes = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(value) {
  const data = typeof value === 'string' ? enc.encode(value) : value;
  return toHex(await crypto.subtle.digest('SHA-256', data));
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Generates a 256-bit CSPRNG opaque token (base64url encoded, 43 chars).
 */
export function generateOpaqueToken(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

/**
 * Verifies a submitted owner recovery key against the stored SHA-256 hex digest.
 */
export async function verifyRecoveryKey(candidateKey, expectedHashHex) {
  if (!candidateKey || !expectedHashHex) return false;
  const candidateHash = await sha256Hex(candidateKey);
  return constantTimeEqual(candidateHash, expectedHashHex.toLowerCase());
}

/**
 * Parses a Cookie header into a map.
 */
export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

export function getSessionCookieName(env) {
  return env?.ALLOW_INSECURE_DEV_COOKIE === 'true' ? DEV_SESSION_COOKIE_NAME : SESSION_COOKIE_NAME;
}

export function buildSessionCookie(token, env) {
  const insecureDev = env?.ALLOW_INSECURE_DEV_COOKIE === 'true';
  const name = getSessionCookieName(env);
  const attrs = [
    `${name}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (!insecureDev) attrs.push('Secure');
  return attrs.join('; ');
}

export function buildClearSessionCookie(env) {
  const insecureDev = env?.ALLOW_INSECURE_DEV_COOKIE === 'true';
  const name = getSessionCookieName(env);
  const attrs = [`${name}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (!insecureDev) attrs.push('Secure');
  return attrs.join('; ');
}

/**
 * Extracts either a Bearer token (`kind: 'bearer'`) or session cookie (`kind: 'cookie'`).
 * Returns null if neither is present.
 */
export function extractCredential(request, env) {
  const auth = request.headers.get('authorization');
  if (auth) {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match && match[1].trim()) {
      return { kind: 'bearer', token: match[1].trim() };
    }
    return null;
  }
  const cookies = parseCookies(request.headers.get('cookie'));
  const name = getSessionCookieName(env);
  if (cookies[name]) {
    return { kind: 'cookie', token: cookies[name] };
  }
  return null;
}

/**
 * Checks whether an authenticated actor has a required scope.
 */
export function hasScope(actor, requiredScope) {
  if (!actor || !Array.isArray(actor.scopes)) return false;
  if (actor.scopes.includes('admin')) return true;
  return actor.scopes.includes(requiredScope);
}

/**
 * Enforces exact Origin matching + session-bound CSRF token on state-changing browser cookie calls.
 * Bearer-token agent requests are exempt from CSRF cookies (browsers don't attach Authorization automatically).
 */
export async function verifyBrowserCsrf(request, actor) {
  if (actor?.authKind === 'bearer') {
    return { ok: true };
  }
  const reqUrl = new URL(request.url);
  const origin = request.headers.get('origin');
  if (!origin || origin !== reqUrl.origin) {
    return { ok: false, reason: 'Missing or mismatched Origin header.' };
  }
  const csrfHeader = request.headers.get(CSRF_HEADER_NAME);
  if (!csrfHeader || !actor?.csrfTokenHash) {
    return { ok: false, reason: 'Missing CSRF token.' };
  }
  const submittedHash = await sha256Hex(csrfHeader);
  if (!constantTimeEqual(submittedHash, actor.csrfTokenHash)) {
    return { ok: false, reason: 'Invalid CSRF token.' };
  }
  return { ok: true };
}

/**
 * Enforces exact Origin matching on unauthenticated browser JSON POSTs (e.g. login).
 * Non-browser CLI clients with no Origin header are still allowed.
 */
export function verifyOriginIfPresent(request) {
  const origin = request.headers.get('origin');
  if (!origin) return { ok: true };
  const reqUrl = new URL(request.url);
  if (origin !== reqUrl.origin) {
    return { ok: false, reason: 'Cross-origin request blocked.' };
  }
  return { ok: true };
}
