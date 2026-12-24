-- Localify v1 Milestone 2: Ingestion upload staging details
-- Keeps 0001_initial.sql untouched; adds nullable staging columns to `uploads`.

ALTER TABLE uploads ADD COLUMN media_id TEXT;
ALTER TABLE uploads ADD COLUMN audio_mime TEXT;
ALTER TABLE uploads ADD COLUMN audio_codec TEXT;
ALTER TABLE uploads ADD COLUMN provider_version TEXT;
ALTER TABLE uploads ADD COLUMN artwork_id TEXT;
ALTER TABLE uploads ADD COLUMN artwork_sha256 TEXT;
ALTER TABLE uploads ADD COLUMN artwork_object_key TEXT;
ALTER TABLE uploads ADD COLUMN artwork_bytes INTEGER;
ALTER TABLE uploads ADD COLUMN artwork_mime TEXT;

CREATE INDEX IF NOT EXISTS idx_uploads_sha256 ON uploads (expected_sha256, state);
