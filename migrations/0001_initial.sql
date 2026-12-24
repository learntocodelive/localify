-- Localify v1 Initial D1 Schema (SQLite)
-- All IDs are UUID text strings; timestamps are UTC ms integers; byte counts are integers.
-- Soft-delete tombstones & changes log retained for 90 days.

PRAGMA foreign_keys = ON;

-- Immutable audio blobs (separated from track metadata so edits never invalidate cached slices)
CREATE TABLE IF NOT EXISTS media (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL UNIQUE,
  object_key TEXT NOT NULL,
  provider_version TEXT,
  mime TEXT NOT NULL,
  codec TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  state TEXT NOT NULL CHECK (state IN ('active', 'deleting', 'deleted')),
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);

-- Immutable cover artwork blobs (512x512 WebP)
CREATE TABLE IF NOT EXISTS artwork (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL UNIQUE,
  object_key TEXT NOT NULL,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  created_at INTEGER NOT NULL
);

-- Track metadata (mutable; references immutable media_id)
CREATE TABLE IF NOT EXISTS tracks (
  id TEXT PRIMARY KEY,
  media_id TEXT NOT NULL REFERENCES media(id),
  title TEXT NOT NULL,
  artist TEXT,
  album TEXT,
  album_artist TEXT,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  artwork_id TEXT REFERENCES artwork(id),
  genre TEXT,
  year INTEGER,
  bpm REAL,
  energy REAL,
  mood_json TEXT,
  loudness_lufs REAL,
  true_peak_db REAL,
  source_provider TEXT,
  source_id TEXT,
  source_url TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

-- Playlists
CREATE TABLE IF NOT EXISTS playlists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

-- Playlist items (fractional sort_key + id tie-break for conflict-free concurrent reorders)
CREATE TABLE IF NOT EXISTS playlist_items (
  id TEXT PRIMARY KEY,
  playlist_id TEXT NOT NULL REFERENCES playlists(id),
  track_id TEXT NOT NULL REFERENCES tracks(id),
  sort_key REAL NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  added_at INTEGER NOT NULL,
  deleted_at INTEGER
);

-- Monotonic sync change feed
CREATE TABLE IF NOT EXISTS changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('track', 'playlist', 'playlist_item', 'media', 'artwork')),
  entity_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
  changed_at INTEGER NOT NULL
);

-- Idempotency receipts for mutations & writes
CREATE TABLE IF NOT EXISTS mutations (
  actor_id TEXT NOT NULL,
  mutation_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (actor_id, mutation_id)
);

-- Upload reservations (24h TTL, <=25 MiB per track in v1)
CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  expected_sha256 TEXT NOT NULL,
  expected_bytes INTEGER NOT NULL CHECK (expected_bytes > 0),
  reserved_bytes INTEGER NOT NULL CHECK (reserved_bytes >= 0),
  object_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('reserved', 'uploaded', 'committed', 'aborted', 'expired')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (actor_id, idempotency_key)
);

-- Auth credentials (opaque owner browser sessions & scoped agent bearer tokens, stored SHA-256 hashed)
CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('session', 'agent')),
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token_hash TEXT,
  scopes_json TEXT NOT NULL,
  name TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL
);

-- Short-lived device pairing requests (5 min TTL)
CREATE TABLE IF NOT EXISTS pairings (
  id TEXT PRIMARY KEY,
  device_secret_hash TEXT NOT NULL,
  user_code_hash TEXT NOT NULL,
  device_name TEXT NOT NULL,
  requested_scopes_json TEXT NOT NULL,
  approved_scopes_json TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'denied', 'exchanged', 'expired')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- Monthly & global usage accounting for cost/quota guards
CREATE TABLE IF NOT EXISTS usage (
  period TEXT NOT NULL,
  metric TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (period, metric)
);

-- Deferred object garbage collection queue
CREATE TABLE IF NOT EXISTS gc_jobs (
  id TEXT PRIMARY KEY,
  object_key TEXT NOT NULL,
  provider_version TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'done', 'failed')),
  retry_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL
);

-- Instance settings (e.g., library_id, cursor floor, quota overrides)
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);

-- Required indexes
CREATE INDEX IF NOT EXISTS idx_tracks_deleted_updated ON tracks (deleted_at, updated_at);
CREATE INDEX IF NOT EXISTS idx_tracks_source ON tracks (source_provider, source_id);
CREATE INDEX IF NOT EXISTS idx_tracks_media ON tracks (media_id);
CREATE INDEX IF NOT EXISTS idx_playlist_items_order ON playlist_items (playlist_id, deleted_at, sort_key, id);
CREATE INDEX IF NOT EXISTS idx_playlist_items_track ON playlist_items (track_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_changes_changed_at ON changes (changed_at);
CREATE INDEX IF NOT EXISTS idx_uploads_state_expires ON uploads (state, expires_at);
CREATE INDEX IF NOT EXISTS idx_gc_jobs_state_retry ON gc_jobs (state, retry_at);
CREATE INDEX IF NOT EXISTS idx_credentials_kind_revoked ON credentials (kind, revoked_at, expires_at);
