/**
 * Common HTTP utilities for the Localify Worker.
 */
import { ERROR_CODES, jsonError } from '../../../../packages/contracts/index.js';

export const SECURITY_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
});

export function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function getClientKey(request) {
  return request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'local';
}

export async function readJsonBody(request) {
  const ct = (request.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('application/json')) {
    return {
      ok: false,
      response: jsonError(ERROR_CODES.UNSUPPORTED_MEDIA_TYPE, 'Content-Type must be application/json.', 415),
    };
  }
  try {
    return { ok: true, data: await request.json() };
  } catch {
    return { ok: false, response: jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid JSON body.', 400) };
  }
}
