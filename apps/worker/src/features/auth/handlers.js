/**
 * Auth, health, usage, and device-management feature handlers.
 */
import {
  ERROR_CODES,
  OWNER_SCOPES,
  SCOPES,
  SESSION_TTL_MS,
  isValidUuid,
  jsonError,
  jsonOk,
  validateLoginPayload,
} from '../../../../../packages/contracts/index.js';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  extractCredential,
  generateOpaqueToken,
  sha256Hex,
  verifyOriginIfPresent,
  verifyRecoveryKey,
} from '../../../../../packages/auth/index.js';
import { getClientKey, readJsonBody } from '../../common/http.js';
import { createRateLimiter } from '../../common/rate-limit.js';
import {
  insertCredential,
  listCredentials,
  revokeCredentialById,
  revokeSessionByTokenHash,
  rotateCredentialCsrf,
} from '../../db/credentials.js';
import { getOrInitLibraryId, pingDatabase } from '../../db/library.js';
import { createStorageAdapter } from '../../storage/index.js';
import { authenticate, requireScope, requireSessionAndCsrf } from '../../domains/auth.js';
import { getQuotaConfig, getUsageSnapshot } from '../../domains/usage.js';

const loginLimiter = createRateLimiter({ windowMs: 5 * 60 * 1000, maxAttempts: 10 });

export async function handleHealth(env) {
  const storage = createStorageAdapter(env);
  const dbOk = await pingDatabase(env.DB);
  const limits = getQuotaConfig(env);
  return jsonOk({
    ok: dbOk && storage.configured,
    version: 'v1',
    milestone: 6,
    instanceName: env.INSTANCE_NAME || 'localify',
    dbOk,
    storageProfile: storage.profile,
    storageConfigured: storage.configured,
    storageHardCapMiB: limits.storageCapMiB,
    authConfigured: Boolean(env.OWNER_KEY_HASH),
  });
}

export async function handleLogin(request, env) {
  const originCheck = verifyOriginIfPresent(request);
  if (!originCheck.ok) {
    return jsonError(ERROR_CODES.CSRF_INVALID, originCheck.reason, 403);
  }
  const nowMs = Date.now();
  const clientKey = getClientKey(request);
  if (loginLimiter.isLimited(clientKey, nowMs)) {
    return jsonError(ERROR_CODES.RATE_LIMITED, 'Too many failed login attempts. Try again later.', 429);
  }

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return parsedBody.response;

  const validated = validateLoginPayload(parsedBody.data);
  if (!validated.ok) {
    return jsonError(ERROR_CODES.BAD_REQUEST, validated.error, 400);
  }

  const ok = await verifyRecoveryKey(validated.value.recoveryKey, env.OWNER_KEY_HASH);
  if (!ok) {
    loginLimiter.record(clientKey, nowMs);
    return jsonError(ERROR_CODES.UNAUTHORIZED, 'Invalid recovery key.', 401);
  }
  loginLimiter.reset(clientKey);

  // Rotate any existing session cookie presented on login
  const prevCred = extractCredential(request, env);
  if (prevCred?.kind === 'cookie') {
    const prevHash = await sha256Hex(prevCred.token);
    await revokeSessionByTokenHash(env.DB, prevHash, nowMs);
  }

  const sessionId = crypto.randomUUID();
  const sessionToken = generateOpaqueToken(32);
  const csrfToken = generateOpaqueToken(32);
  const [tokenHash, csrfTokenHash] = await Promise.all([sha256Hex(sessionToken), sha256Hex(csrfToken)]);
  const expiresAt = nowMs + SESSION_TTL_MS;

  await insertCredential(env.DB, {
    id: sessionId,
    kind: 'session',
    tokenHash,
    csrfTokenHash,
    scopes: OWNER_SCOPES,
    name: validated.value.deviceName,
    expiresAt,
    nowMs,
  });

  return jsonOk(
    {
      session: {
        id: sessionId,
        kind: 'session',
        name: validated.value.deviceName,
        scopes: OWNER_SCOPES,
        expiresAt,
      },
      csrfToken,
    },
    200,
    { 'set-cookie': buildSessionCookie(sessionToken, env) },
  );
}

export async function handleGetSession(request, env) {
  const actor = await authenticate(request, env);
  if (!actor) {
    return jsonError(ERROR_CODES.UNAUTHORIZED, 'No active session.', 401);
  }

  let csrfToken = null;
  if (actor.authKind === 'cookie') {
    // Rotate CSRF token cleanly so the client can always re-hydrate CSRF safely after reload
    csrfToken = generateOpaqueToken(32);
    const csrfHash = await sha256Hex(csrfToken);
    await rotateCredentialCsrf(env.DB, actor.id, csrfHash, Date.now());
  }

  const libraryId = await getOrInitLibraryId(env.DB);
  return jsonOk({
    libraryId,
    session: {
      id: actor.id,
      kind: actor.kind,
      name: actor.name,
      scopes: actor.scopes,
      expiresAt: actor.expiresAt,
    },
    csrfToken,
  });
}

export async function handleLogout(request, env) {
  const { actor, error } = await requireSessionAndCsrf(request, env);
  if (error) return error;

  await revokeCredentialById(env.DB, actor.id, Date.now());

  return jsonOk(
    { ok: true },
    200,
    actor.authKind === 'cookie' ? { 'set-cookie': buildClearSessionCookie(env) } : {},
  );
}

export async function handleListDevices(request, env) {
  const actor = await authenticate(request, env);
  const denied = requireScope(actor, SCOPES.ADMIN);
  if (denied) return denied;

  const rows = await listCredentials(env.DB, 100);
  const devices = rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    name: row.name,
    scopes: JSON.parse(row.scopes_json),
    current: row.id === actor.id,
    expiresAt: Number(row.expires_at),
    revokedAt: row.revoked_at ? Number(row.revoked_at) : null,
    lastUsedAt: row.last_used_at ? Number(row.last_used_at) : null,
    createdAt: Number(row.created_at),
  }));
  return jsonOk({ devices });
}

export async function handleRevokeDevice(request, env, deviceId) {
  if (!isValidUuid(deviceId)) {
    return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid device ID.', 400);
  }
  const { actor, error } = await requireSessionAndCsrf(request, env, SCOPES.ADMIN);
  if (error) return error;

  const nowMs = Date.now();
  const res = await revokeCredentialById(env.DB, deviceId, nowMs, { onlyActive: true });

  if (!res?.meta?.changes) {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Device not found or already revoked.', 404);
  }
  return jsonOk(
    { ok: true, id: deviceId, revokedAt: nowMs },
    200,
    deviceId === actor.id && actor.authKind === 'cookie'
      ? { 'set-cookie': buildClearSessionCookie(env) }
      : {},
  );
}

export async function handleUsage(request, env) {
  const actor = await authenticate(request, env);
  const denied = requireScope(actor, SCOPES.ADMIN);
  if (denied) return denied;
  const snapshot = await getUsageSnapshot(env.DB, env);
  return jsonOk(snapshot);
}
