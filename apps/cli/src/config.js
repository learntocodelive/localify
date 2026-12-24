/**
 * Localify CLI configuration, credential storage (chmod 0700 dir / 0600 file),
 * and local upload journal helpers.
 * Never prints or leaks raw Bearer tokens.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function getConfigDir() {
  const override = process.env.LOCALIFY_CONFIG_DIR;
  if (override && override.trim()) return path.resolve(override.trim());
  return path.join(os.homedir(), '.config', 'localify');
}

export function getCredentialsPath() {
  return path.join(getConfigDir(), 'credentials.json');
}

export function getJournalPath() {
  return path.join(getConfigDir(), 'uploads-journal.json');
}

export function ensureConfigDir() {
  const dir = getConfigDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  return dir;
}

function writeSecretFileAtomic(filePath, data) {
  ensureConfigDir();
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  const json = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmpPath, json, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // ignore
  }
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore
  }
}

export function saveCredentials({ url, token, credential }) {
  const payload = {
    url: String(url).replace(/\/+$/, ''),
    token: String(token),
    credential: credential
      ? {
          id: credential.id,
          kind: credential.kind || 'agent',
          name: credential.name,
          scopes: Array.isArray(credential.scopes) ? credential.scopes : [],
          expiresAt: credential.expiresAt,
          createdAt: credential.createdAt,
        }
      : null,
    savedAt: Date.now(),
  };
  const filePath = getCredentialsPath();
  writeSecretFileAtomic(filePath, payload);
  return filePath;
}

export function loadCredentials() {
  const filePath = getCredentialsPath();
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.url || !parsed.token) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clearCredentials() {
  const filePath = getCredentialsPath();
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
    return true;
  }
  return false;
}

export function inspectCredentialsFile() {
  const filePath = getCredentialsPath();
  if (!fs.existsSync(filePath)) {
    return { exists: false, path: filePath, mode: null, secure: null };
  }
  const st = fs.statSync(filePath);
  const modeNum = st.mode & 0o777;
  const mode = `0${modeNum.toString(8)}`;
  // Ensure no group or world read/write/exec bits
  const secure = (modeNum & 0o077) === 0;
  return { exists: true, path: filePath, mode, secure };
}

export function loadJournal() {
  const filePath = getJournalPath();
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed?.entries) ? parsed.entries : [];
  } catch {
    return [];
  }
}

export function saveJournal(entries) {
  const filePath = getJournalPath();
  if (!entries || entries.length === 0) {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    return;
  }
  writeSecretFileAtomic(filePath, { updatedAt: Date.now(), entries });
}

export function upsertJournalEntry(entry) {
  const entries = loadJournal();
  const idx = entries.findIndex((e) => e.id === entry.id);
  const updated = { ...entry, updatedAt: Date.now() };
  if (idx === -1) entries.push(updated);
  else entries[idx] = updated;
  saveJournal(entries);
  return updated;
}

export function removeJournalEntry(id) {
  const entries = loadJournal();
  const next = entries.filter((e) => e.id !== id);
  if (next.length !== entries.length) saveJournal(next);
}

export function redactToken(text, token) {
  if (!text || !token) return text;
  return String(text).split(token).join('[REDACTED]');
}
