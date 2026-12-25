/**
 * Authentication & authorization domain logic for the Localify Worker.
 */
import { ERROR_CODES, jsonError } from '../../../../packages/contracts/index.js';
import {
  extractCredential,
  hasScope,
  sha256Hex,
  verifyBrowserCsrf,
} from '../../../../packages/auth/index.js';
import { findCredentialByTokenHash } from '../db/credentials.js';

export async function authenticate(request, env, nowMs = Date.now()) {
  const cred = extractCredential(request, env);
  if (!cred) return null;

  const tokenHash = await sha256Hex(cred.token);
  const row = await findCredentialByTokenHash(env.DB, tokenHash);

  if (!row) return null;
  if (row.revoked_at !== null) return null;
  if (Number(row.expires_at) <= nowMs) return null;

  let scopes = [];
  try {
    scopes = JSON.parse(row.scopes_json);
  } catch {
    return null;
  }

  // Enforce credential kind vs transport
  if (cred.kind === 'cookie' && row.kind !== 'session') return null;
  if (cred.kind === 'bearer' && row.kind !== 'agent') return null;

  return {
    id: row.id,
    kind: row.kind,
    authKind: cred.kind,
    name: row.name,
    scopes,
    csrfTokenHash: row.csrf_token_hash,
    expiresAt: Number(row.expires_at),
  };
}

export function requireScope(actor, scope) {
  if (!actor) {
    return jsonError(ERROR_CODES.UNAUTHORIZED, 'Authentication required.', 401);
  }
  if (!hasScope(actor, scope)) {
    return jsonError(ERROR_CODES.FORBIDDEN, `Missing required scope: ${scope}`, 403);
  }
  return null;
}

export async function requireSessionAndCsrf(request, env, scope = null) {
  const actor = await authenticate(request, env);
  if (!actor) return { error: jsonError(ERROR_CODES.UNAUTHORIZED, 'Authentication required.', 401) };
  if (scope && !hasScope(actor, scope)) {
    return { error: jsonError(ERROR_CODES.FORBIDDEN, `Missing required scope: ${scope}`, 403) };
  }
  const csrf = await verifyBrowserCsrf(request, actor);
  if (!csrf.ok) {
    return { error: jsonError(ERROR_CODES.CSRF_INVALID, csrf.reason, 403) };
  }
  return { actor };
}
