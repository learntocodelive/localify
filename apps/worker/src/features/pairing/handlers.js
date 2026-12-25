/**
 * Localify Milestone 5 Worker handlers: Device-Code Agent Pairing.
 *
 * Flow:
 * 1. CLI calls `POST /api/v1/pairings` (public, per-isolate IP rate-limited)
 *    -> stores SHA-256 hashed `device_secret` + `user_code` with 5-min TTL.
 * 2. Owner browser looks up code via `GET /api/v1/pairings/lookup?code=XXXX-XXXX` (owner admin session only).
 * 3. Owner approves/denies via `POST /api/v1/pairings/:id/approve` (owner admin session + CSRF).
 * 4. CLI exchanges secret via `POST /api/v1/pairings/:id/exchange` (public with `deviceSecret`):
 *    - 202 `{ status: 'pending' }` while waiting
 *    - 403 if denied
 *    - 410 if expired or already exchanged
 *    - 200 `{ status: 'approved', token, credential }` ONCE (atomically transitions approved -> exchanged)
 */
import {
  AGENT_TOKEN_TTL_MS,
  ERROR_CODES,
  PAIRING_TTL_MS,
  SENSITIVE_SCOPES,
  USER_CODE_ALPHABET,
  formatUserCode,
  isValidUuid,
  jsonError,
  jsonOk,
  normalizeUserCode,
  validateApprovePairingPayload,
  validateCreatePairingPayload,
  validateExchangePairingPayload,
} from '../../../../../packages/contracts/index.js';
import {
  constantTimeEqual,
  generateOpaqueToken,
  sha256Hex,
  verifyOriginIfPresent,
} from '../../../../../packages/auth/index.js';

const SENSITIVE_SCOPE_SET = new Set(SENSITIVE_SCOPES);

// Per-isolate IP rate limiter for public pairing creation & exchange
const pairingRateMap = new Map();
const PAIRING_RATE_WINDOW_MS = 5 * 60 * 1000;
const PAIRING_CREATE_MAX_PER_WINDOW = 10;
const PAIRING_RATE_MAX_ENTRIES = 1000;

function getClientKey(request) {
  return request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'local';
}

function checkAndRecordPairingRate(clientKey, nowMs) {
  if (pairingRateMap.size > PAIRING_RATE_MAX_ENTRIES) {
    for (const [k, v] of pairingRateMap) {
      if (nowMs - v.windowStart > PAIRING_RATE_WINDOW_MS) pairingRateMap.delete(k);
    }
  }
  const entry = pairingRateMap.get(clientKey);
  if (!entry || nowMs - entry.windowStart > PAIRING_RATE_WINDOW_MS) {
    pairingRateMap.set(clientKey, { windowStart: nowMs, count: 1 });
    return true;
  }
  if (entry.count >= PAIRING_CREATE_MAX_PER_WINDOW) {
    return false;
  }
  entry.count += 1;
  return true;
}

/**
 * Generates an 8-character pairing code from USER_CODE_ALPHABET (32 chars).
 * 256 is an exact multiple of 32, so `byte % 32` is completely unbiased.
 */
function generateUserCode() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let raw = '';
  for (let i = 0; i < 8; i += 1) {
    raw += USER_CODE_ALPHABET[bytes[i] % USER_CODE_ALPHABET.length];
  }
  return { normalized: raw, formatted: formatUserCode(raw) };
}

function parseScopesJson(raw) {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function handleCreatePairing(request, env, body) {
  const originCheck = verifyOriginIfPresent(request);
  if (!originCheck.ok) {
    return jsonError(ERROR_CODES.CSRF_INVALID, originCheck.reason, 403);
  }

  const nowMs = Date.now();
  const clientKey = getClientKey(request);
  if (!checkAndRecordPairingRate(clientKey, nowMs)) {
    return jsonError(ERROR_CODES.RATE_LIMITED, 'Too many pairing requests. Try again shortly.', 429);
  }

  const validated = validateCreatePairingPayload(body);
  if (!validated.ok) {
    return jsonError(ERROR_CODES.BAD_REQUEST, validated.error, 400);
  }

  const { deviceName, requestedScopes } = validated.value;
  const pairingId = crypto.randomUUID();
  const deviceSecret = generateOpaqueToken(32);
  const deviceSecretHash = await sha256Hex(deviceSecret);
  const expiresAt = nowMs + PAIRING_TTL_MS;

  let userCode = null;
  let userCodeHash = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = generateUserCode();
    const candidateHash = await sha256Hex(candidate.normalized);
    const existing = await env.DB.prepare(
      `SELECT id FROM pairings WHERE user_code_hash = ? AND state = 'pending' AND expires_at > ? LIMIT 1`,
    )
      .bind(candidateHash, nowMs)
      .first();
    if (!existing) {
      userCode = candidate;
      userCodeHash = candidateHash;
      break;
    }
  }
  if (!userCode || !userCodeHash) {
    return jsonError(ERROR_CODES.INTERNAL_ERROR, 'Could not generate a unique pairing code.', 500);
  }

  await env.DB.prepare(
    `INSERT INTO pairings (
       id, device_secret_hash, user_code_hash, device_name,
       requested_scopes_json, approved_scopes_json, state, expires_at, created_at
     ) VALUES (?, ?, ?, ?, ?, NULL, 'pending', ?, ?)`,
  )
    .bind(
      pairingId,
      deviceSecretHash,
      userCodeHash,
      deviceName,
      JSON.stringify(requestedScopes),
      expiresAt,
      nowMs,
    )
    .run();

  const origin = new URL(request.url).origin;
  const verificationUrl = `${origin}/?pair=${encodeURIComponent(userCode.formatted)}`;

  return jsonOk(
    {
      pairingId,
      userCode: userCode.formatted,
      deviceSecret,
      deviceName,
      expiresAt,
      requestedScopes,
      verificationUrl,
    },
    201,
  );
}

export async function handleLookupPairing(env, url) {
  const codeParam = url.searchParams.get('code') || '';
  const normalized = normalizeUserCode(codeParam);
  if (!normalized) {
    return jsonError(
      ERROR_CODES.BAD_REQUEST,
      'Invalid pairing code. Expected 8 characters (XXXX-XXXX).',
      400,
    );
  }

  const nowMs = Date.now();
  const codeHash = await sha256Hex(normalized);
  const row = await env.DB.prepare(
    `SELECT id, device_name, requested_scopes_json, state, expires_at, created_at
     FROM pairings
     WHERE user_code_hash = ?
     ORDER BY created_at DESC
     LIMIT 1`,
  )
    .bind(codeHash)
    .first();

  if (!row) {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Pairing code not found.', 404);
  }

  if (row.state === 'pending' && Number(row.expires_at) <= nowMs) {
    await env.DB.prepare(`UPDATE pairings SET state = 'expired' WHERE id = ? AND state = 'pending'`)
      .bind(row.id)
      .run();
    return jsonError(ERROR_CODES.GONE, 'Pairing code has expired.', 410);
  }
  if (row.state === 'expired') {
    return jsonError(ERROR_CODES.GONE, 'Pairing code has expired.', 410);
  }
  if (row.state !== 'pending') {
    return jsonError(ERROR_CODES.CONFLICT, `Pairing request has already been ${row.state}.`, 409);
  }

  const requestedScopes = parseScopesJson(row.requested_scopes_json);
  const sensitiveScopes = requestedScopes.filter((s) => SENSITIVE_SCOPE_SET.has(s));

  return jsonOk({
    pairing: {
      id: row.id,
      userCode: formatUserCode(normalized),
      deviceName: row.device_name,
      requestedScopes,
      sensitiveScopes,
      state: row.state,
      expiresAt: Number(row.expires_at),
      createdAt: Number(row.created_at),
    },
  });
}

export async function handleApprovePairing(env, pairingId, body) {
  if (!isValidUuid(pairingId)) {
    return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid pairing ID.', 400);
  }

  const validated = validateApprovePairingPayload(body);
  if (!validated.ok) {
    return jsonError(ERROR_CODES.BAD_REQUEST, validated.error, 400);
  }

  const nowMs = Date.now();
  const row = await env.DB.prepare(
    `SELECT id, state, expires_at FROM pairings WHERE id = ?`,
  )
    .bind(pairingId)
    .first();

  if (!row) {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Pairing request not found.', 404);
  }
  if (row.state === 'expired' || (row.state === 'pending' && Number(row.expires_at) <= nowMs)) {
    if (row.state === 'pending') {
      await env.DB.prepare(`UPDATE pairings SET state = 'expired' WHERE id = ? AND state = 'pending'`)
        .bind(pairingId)
        .run();
    }
    return jsonError(ERROR_CODES.GONE, 'Pairing request has expired.', 410);
  }
  if (row.state !== 'pending') {
    return jsonError(ERROR_CODES.CONFLICT, `Pairing request has already been ${row.state}.`, 409);
  }

  if (!validated.value.approve) {
    const upd = await env.DB.prepare(
      `UPDATE pairings
       SET state = 'denied', approved_scopes_json = NULL
       WHERE id = ? AND state = 'pending' AND expires_at > ?`,
    )
      .bind(pairingId, nowMs)
      .run();
    if (!upd?.meta?.changes) {
      const latest = await env.DB.prepare(`SELECT state FROM pairings WHERE id = ?`).bind(pairingId).first();
      if (!latest || latest.state === 'expired') {
        return jsonError(ERROR_CODES.GONE, 'Pairing request has expired.', 410);
      }
      return jsonError(ERROR_CODES.CONFLICT, `Pairing request has already been ${latest.state}.`, 409);
    }
    return jsonOk({ ok: true, id: pairingId, state: 'denied' });
  }

  const { approvedScopes } = validated.value;
  const upd = await env.DB.prepare(
    `UPDATE pairings
     SET state = 'approved', approved_scopes_json = ?
     WHERE id = ? AND state = 'pending' AND expires_at > ?`,
  )
    .bind(JSON.stringify(approvedScopes), pairingId, nowMs)
    .run();

  if (!upd?.meta?.changes) {
    const latest = await env.DB.prepare(`SELECT state FROM pairings WHERE id = ?`).bind(pairingId).first();
    if (!latest || latest.state === 'expired') {
      return jsonError(ERROR_CODES.GONE, 'Pairing request has expired.', 410);
    }
    return jsonError(ERROR_CODES.CONFLICT, `Pairing request has already been ${latest.state}.`, 409);
  }

  return jsonOk({
    ok: true,
    id: pairingId,
    state: 'approved',
    approvedScopes,
  });
}

export async function handleExchangePairing(env, pairingId, body) {
  if (!isValidUuid(pairingId)) {
    return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid pairing ID.', 400);
  }

  const validated = validateExchangePairingPayload(body);
  if (!validated.ok) {
    return jsonError(ERROR_CODES.BAD_REQUEST, validated.error, 400);
  }

  const nowMs = Date.now();
  const row = await env.DB.prepare(
    `SELECT id, device_secret_hash, device_name, approved_scopes_json, state, expires_at
     FROM pairings
     WHERE id = ?`,
  )
    .bind(pairingId)
    .first();

  if (!row) {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Pairing request not found.', 404);
  }

  const candidateHash = await sha256Hex(validated.value.deviceSecret);
  if (!constantTimeEqual(candidateHash, row.device_secret_hash)) {
    return jsonError(ERROR_CODES.UNAUTHORIZED, 'Invalid device secret.', 401);
  }

  if (row.state === 'exchanged') {
    return jsonError(ERROR_CODES.GONE, 'Pairing code has already been exchanged.', 410, {
      status: 'exchanged',
    });
  }
  if (row.state === 'expired') {
    return jsonError(ERROR_CODES.GONE, 'Pairing request has expired.', 410, { status: 'expired' });
  }
  if (Number(row.expires_at) <= nowMs) {
    await env.DB.prepare(
      `UPDATE pairings SET state = 'expired' WHERE id = ? AND state IN ('pending', 'approved')`,
    )
      .bind(pairingId)
      .run();
    return jsonError(ERROR_CODES.GONE, 'Pairing request has expired.', 410, { status: 'expired' });
  }
  if (row.state === 'pending') {
    return jsonOk({ status: 'pending', expiresAt: Number(row.expires_at) }, 202);
  }
  if (row.state === 'denied') {
    return jsonError(ERROR_CODES.FORBIDDEN, 'Pairing request was denied by owner.', 403, {
      status: 'denied',
    });
  }
  if (row.state !== 'approved') {
    return jsonError(ERROR_CODES.GONE, `Pairing request unavailable (${row.state}).`, 410);
  }

  const approvedScopes = parseScopesJson(row.approved_scopes_json);
  const credId = crypto.randomUUID();
  const token = generateOpaqueToken(32);
  const tokenHash = await sha256Hex(token);
  const credExpiresAt = nowMs + AGENT_TOKEN_TTL_MS;

  // Atomically mark exchanged and create credential only if the UPDATE actually transitioned 1 row
  const [updRes] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE pairings
       SET state = 'exchanged'
       WHERE id = ? AND state = 'approved' AND expires_at > ?`,
    ).bind(pairingId, nowMs),
    env.DB.prepare(
      `INSERT INTO credentials (
         id, kind, token_hash, csrf_token_hash, scopes_json, name, expires_at, created_at, last_used_at
       )
       SELECT ?, 'agent', ?, NULL, ?, ?, ?, ?, ?
       WHERE changes() = 1`,
    ).bind(
      credId,
      tokenHash,
      JSON.stringify(approvedScopes),
      row.device_name,
      credExpiresAt,
      nowMs,
      nowMs,
    ),
  ]);

  if (!updRes?.meta?.changes) {
    return jsonError(ERROR_CODES.GONE, 'Pairing code has already been exchanged or expired.', 410, {
      status: 'exchanged',
    });
  }

  return jsonOk({
    status: 'approved',
    token,
    credential: {
      id: credId,
      kind: 'agent',
      name: row.device_name,
      scopes: approvedScopes,
      expiresAt: credExpiresAt,
      createdAt: nowMs,
    },
  });
}
