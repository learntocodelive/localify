/**
 * D1 database interactions for credentials, browser sessions, and paired devices.
 */
export async function findCredentialByTokenHash(db, tokenHash) {
  return db
    .prepare(
      `SELECT id, kind, csrf_token_hash, scopes_json, name, expires_at, revoked_at
       FROM credentials
       WHERE token_hash = ?`,
    )
    .bind(tokenHash)
    .first();
}

export async function revokeSessionByTokenHash(db, tokenHash, nowMs) {
  return db
    .prepare(`UPDATE credentials SET revoked_at = ? WHERE token_hash = ? AND kind = 'session'`)
    .bind(nowMs, tokenHash)
    .run();
}

export async function insertCredential(db, {
  id,
  kind,
  tokenHash,
  csrfTokenHash,
  scopes,
  name,
  expiresAt,
  nowMs,
}) {
  return db
    .prepare(
      `INSERT INTO credentials (id, kind, token_hash, csrf_token_hash, scopes_json, name, expires_at, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, kind, tokenHash, csrfTokenHash, JSON.stringify(scopes), name, expiresAt, nowMs, nowMs)
    .run();
}

export async function rotateCredentialCsrf(db, credentialId, csrfTokenHash, nowMs) {
  return db
    .prepare(`UPDATE credentials SET csrf_token_hash = ?, last_used_at = ? WHERE id = ?`)
    .bind(csrfTokenHash, nowMs, credentialId)
    .run();
}

export async function revokeCredentialById(db, credentialId, nowMs, { onlyActive = false } = {}) {
  const sql = onlyActive
    ? `UPDATE credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`
    : `UPDATE credentials SET revoked_at = ? WHERE id = ?`;
  return db.prepare(sql).bind(nowMs, credentialId).run();
}

export async function listCredentials(db, limit = 100) {
  const res = await db
    .prepare(
      `SELECT id, kind, name, scopes_json, expires_at, revoked_at, last_used_at, created_at
       FROM credentials
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .bind(limit)
    .all();
  return res?.results || [];
}
