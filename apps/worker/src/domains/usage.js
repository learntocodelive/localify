/**
 * D1-backed quota & usage accounting domain guards.
 * Fails closed on new writes/uploads if accounting cannot be read.
 */
import {
  DEFAULT_MONTHLY_EGRESS_LIMIT_MIB,
  DEFAULT_MONTHLY_READ_LIMIT,
  DEFAULT_MONTHLY_WRITE_LIMIT,
  DEFAULT_STORAGE_HARD_CAP_MIB,
  STORAGE_STOP_RATIO,
  STORAGE_WARN_RATIO,
  currentUsagePeriod,
} from '../../../../packages/contracts/index.js';

export function getQuotaConfig(env) {
  const storageCapMiB = Number.parseInt(env?.STORAGE_HARD_CAP_MIB || String(DEFAULT_STORAGE_HARD_CAP_MIB), 10);
  const monthlyWriteLimit = Number.parseInt(env?.MONTHLY_WRITE_LIMIT || String(DEFAULT_MONTHLY_WRITE_LIMIT), 10);
  const monthlyReadLimit = Number.parseInt(env?.MONTHLY_READ_LIMIT || String(DEFAULT_MONTHLY_READ_LIMIT), 10);
  const monthlyEgressCapMiB = Number.parseInt(
    env?.MONTHLY_EGRESS_LIMIT_MIB || String(DEFAULT_MONTHLY_EGRESS_LIMIT_MIB),
    10,
  );
  return {
    storageCapBytes: (Number.isFinite(storageCapMiB) ? storageCapMiB : DEFAULT_STORAGE_HARD_CAP_MIB) * 1024 * 1024,
    storageCapMiB: Number.isFinite(storageCapMiB) ? storageCapMiB : DEFAULT_STORAGE_HARD_CAP_MIB,
    monthlyWriteLimit: Number.isFinite(monthlyWriteLimit) ? monthlyWriteLimit : DEFAULT_MONTHLY_WRITE_LIMIT,
    monthlyReadLimit: Number.isFinite(monthlyReadLimit) ? monthlyReadLimit : DEFAULT_MONTHLY_READ_LIMIT,
    monthlyEgressCapBytes:
      (Number.isFinite(monthlyEgressCapMiB) ? monthlyEgressCapMiB : DEFAULT_MONTHLY_EGRESS_LIMIT_MIB) * 1024 * 1024,
  };
}

export async function recordUsage(db, metric, delta, period = currentUsagePeriod()) {
  if (!Number.isInteger(delta) || delta === 0) return;
  await db
    .prepare(
      `INSERT INTO usage (period, metric, quantity)
       VALUES (?, ?, ?)
       ON CONFLICT(period, metric) DO UPDATE SET quantity = MAX(0, quantity + excluded.quantity)`,
    )
    .bind(period, metric, delta)
    .run();
}

export async function getUsageSnapshot(db, env, nowMs = Date.now()) {
  const period = currentUsagePeriod(nowMs);
  const limits = getQuotaConfig(env);

  const [mediaRow, artRow, reservedRow, usageRows] = await Promise.all([
    db.prepare(`SELECT COALESCE(SUM(bytes), 0) AS total FROM media WHERE state = 'active'`).first(),
    db.prepare(`SELECT COALESCE(SUM(bytes), 0) AS total FROM artwork`).first(),
    db
      .prepare(
        `SELECT COALESCE(SUM(reserved_bytes), 0) AS total FROM uploads WHERE state IN ('reserved', 'uploaded') AND expires_at > ?`,
      )
      .bind(nowMs)
      .first(),
    db.prepare(`SELECT metric, quantity FROM usage WHERE period = ?`).bind(period).all(),
  ]);

  const metrics = {};
  for (const row of usageRows?.results || []) {
    metrics[row.metric] = Number(row.quantity) || 0;
  }

  const mediaBytes = Number(mediaRow?.total) || 0;
  const artworkBytes = Number(artRow?.total) || 0;
  const reservedBytes = Number(reservedRow?.total) || 0;
  const effectiveStorageBytes = mediaBytes + artworkBytes + reservedBytes;
  const storageRatio = limits.storageCapBytes > 0 ? effectiveStorageBytes / limits.storageCapBytes : 1;

  const writeOps = metrics.write_ops || 0;
  const readOps = metrics.read_ops || 0;
  const egressBytes = metrics.egress_bytes || 0;

  return {
    period,
    storage: {
      mediaBytes,
      artworkBytes,
      reservedBytes,
      usedBytes: mediaBytes + artworkBytes,
      effectiveBytes: effectiveStorageBytes,
      capBytes: limits.storageCapBytes,
      capMiB: limits.storageCapMiB,
      ratio: Number(storageRatio.toFixed(4)),
      warning: storageRatio >= STORAGE_WARN_RATIO,
      uploadsBlocked: storageRatio >= STORAGE_STOP_RATIO,
    },
    operations: {
      writeOps,
      writeLimit: limits.monthlyWriteLimit,
      readOps,
      readLimit: limits.monthlyReadLimit,
      egressBytes,
      egressCapBytes: limits.monthlyEgressCapBytes,
    },
  };
}

/**
 * Checks whether a new upload of `incomingBytes` is permitted under hard quota guards.
 * Fails closed (returns allowed: false, code: 'USAGE_UNAVAILABLE') if D1 fails.
 */
export async function checkUploadQuota(db, env, incomingBytes, nowMs = Date.now()) {
  let snap;
  try {
    snap = await getUsageSnapshot(db, env, nowMs);
  } catch (err) {
    return {
      allowed: false,
      status: 503,
      code: 'USAGE_UNAVAILABLE',
      message: `Usage accounting unavailable (failing closed): ${err.message}`,
    };
  }

  const nextBytes = snap.storage.effectiveBytes + incomingBytes;
  const stopBytes = Math.floor(snap.storage.capBytes * STORAGE_STOP_RATIO);
  if (nextBytes > stopBytes) {
    return {
      allowed: false,
      status: 507,
      code: 'QUOTA_EXCEEDED',
      message: 'Storage quota reached (90% safety stop). Delete tracks or raise cap before uploading.',
      snapshot: snap,
    };
  }
  if (snap.operations.writeOps >= snap.operations.writeLimit) {
    return {
      allowed: false,
      status: 507,
      code: 'QUOTA_EXCEEDED',
      message: 'Monthly write operation budget exhausted.',
      snapshot: snap,
    };
  }
  return { allowed: true, snapshot: snap };
}
