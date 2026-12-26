#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  askConfirm,
  askSecret,
  askSelect,
  askText,
  c,
  fail,
  header,
  info,
  ok,
  waitForEnter,
  warn,
} from './lib/prompt.mjs';
import {
  createD1DatabaseApi,
  createR2BucketApi,
  listD1DatabasesApi,
  listR2BucketsApi,
  verifyCloudflareToken,
} from './lib/cloudflare-api.mjs';
import {
  inspectAndConfigureB2Lifecycle,
  normalizeB2Endpoint,
  testB2Bucket,
} from './lib/storage-b2.mjs';

const ROOT_DIR = process.cwd();
const STATE_DIR = path.join(ROOT_DIR, '.localify');
const CONFIG_PATH = path.join(STATE_DIR, 'config.json');
const SECRETS_PATH = path.join(STATE_DIR, 'secrets.env');

const INSTANCE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,40}[a-z0-9])?$/;
const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9.-]{4,61}[a-z0-9]$/;
const R2_BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

// ── CLI args ──────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const opts = {
    help: false,
    check: false,
    reset: false,
    nonInteractive: false,
    skipProvision: false,
    profile: null,
    fromStep: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--check') opts.check = true;
    else if (arg === '--reset') opts.reset = true;
    else if (arg === '--non-interactive') opts.nonInteractive = true;
    else if (arg === '--skip-provision') opts.skipProvision = true;
    else if (arg === '--reconfigure') opts.fromStep = 2;
    else if (arg === '--from') {
      const next = Number.parseInt(argv[i + 1], 10);
      if (!Number.isInteger(next) || next < 2 || next > 6) {
        throw new Error('--from must be a step number between 2 and 6.');
      }
      opts.fromStep = next;
      i += 1;
    } else if (arg.startsWith('--from=')) {
      const val = Number.parseInt(arg.slice('--from='.length), 10);
      if (!Number.isInteger(val) || val < 2 || val > 6) {
        throw new Error('--from must be a step number between 2 and 6.');
      }
      opts.fromStep = val;
    } else if (arg === '--profile') {
      const next = argv[i + 1];
      if (next !== 'b2' && next !== 'r2') {
        throw new Error('--profile must be either "b2" or "r2".');
      }
      opts.profile = next;
      i += 1;
    } else if (arg.startsWith('--profile=')) {
      const val = arg.slice('--profile='.length);
      if (val !== 'b2' && val !== 'r2') {
        throw new Error('--profile must be either "b2" or "r2".');
      }
      opts.profile = val;
    } else {
      throw new Error(`Unknown option: ${arg} (run with --help for usage)`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`
${c.bold('Localify Setup Wizard')}

Usage:
  pnpm run setup                      Interactive setup (auto-resumes where you left off)
  pnpm run setup --from <2-6>         Re-run starting from a specific step (2-6)
  pnpm run setup --reconfigure        Re-run all interactive steps from step 2
  pnpm run setup --check              Read-only tool & config check
  pnpm run setup --profile b2|r2      Preselect storage profile
  pnpm run setup --skip-provision     Configure & validate without creating CF resources
  pnpm run setup --non-interactive    Validate existing saved config (CI/agent friendly)
  pnpm run setup --reset              Clear saved .localify/ config and secrets

Note: Always include "run" ("pnpm run setup", not bare "pnpm setup" which is a built-in pnpm command).

Files written (all gitignored):
  .localify/config.json    Non-secret instance configuration
  .localify/secrets.env    Credentials & keys (chmod 0600 — never commit or paste in chat)
`);
}

// ── State persistence (strict permissions, no secrets in config.json) ─────────

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(STATE_DIR, 0o700);
  } catch {
    // Windows / restricted fs
  }
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    warn(`Could not parse ${CONFIG_PATH}; starting from defaults.`);
    return {};
  }
}

function saveConfig(config) {
  ensureStateDir();
  const payload = `${JSON.stringify(config, null, 2)}\n`;
  fs.writeFileSync(CONFIG_PATH, payload, { mode: 0o600 });
  try {
    fs.chmodSync(CONFIG_PATH, 0o600);
  } catch {
    // Ignore on filesystems without POSIX perms
  }
}

function loadSecrets() {
  if (!fs.existsSync(SECRETS_PATH)) return {};
  const out = {};
  const lines = fs.readFileSync(SECRETS_PATH, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (val.startsWith("'") && val.endsWith("'")) {
      val = val.slice(1, -1).replace(/'\\''/g, "'");
    } else if (val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    out[key] = val;
  }
  return out;
}

function shellQuoteEnv(val) {
  return `'${String(val).replace(/'/g, `'\\''`)}'`;
}

function saveSecrets(secrets) {
  ensureStateDir();
  const orderedKeys = Object.keys(secrets).sort();
  const lines = [
    '# Localify local secrets (DO NOT COMMIT, DO NOT PASTE IN CHAT)',
    '# Written by: pnpm run setup',
    ...orderedKeys
      .filter((k) => secrets[k] !== undefined && secrets[k] !== '')
      .map((k) => `${k}=${shellQuoteEnv(secrets[k])}`),
    '',
  ];
  fs.writeFileSync(SECRETS_PATH, lines.join('\n'), { mode: 0o600 });
  try {
    fs.chmodSync(SECRETS_PATH, 0o600);
  } catch {
    // Ignore on filesystems without POSIX perms
  }
}

function maskHint(value) {
  if (!value) return '';
  if (value.length <= 6) return '****';
  return `${value.slice(0, 3)}…${value.slice(-3)}`;
}

function generateRecoveryKey() {
  // 256 bits of CSPRNG entropy encoded as grouped base64url characters
  const raw = crypto.randomBytes(32).toString('base64url');
  return raw;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

// ── External command helpers (no shell interpolation) ─────────────────────────

function probeCommand(cmd, args = ['--version']) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error || res.status !== 0) {
    return { found: false, version: null };
  }
  const firstLine = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || '';
  return { found: true, version: firstLine };
}

function resolveWrangler() {
  const localBin = path.join(
    ROOT_DIR,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler',
  );
  if (fs.existsSync(localBin)) {
    return { cmd: localBin, prefixArgs: [], mode: 'local' };
  }
  const globalProbe = probeCommand('wrangler', ['--version']);
  if (globalProbe.found) {
    return { cmd: 'wrangler', prefixArgs: [], mode: 'global', version: globalProbe.version };
  }
  return { cmd: 'pnpm', prefixArgs: ['dlx', 'wrangler'], mode: 'dlx' };
}

function wranglerEnv(secrets, config) {
  const env = { ...process.env };
  if (secrets.CLOUDFLARE_API_TOKEN) {
    env.CLOUDFLARE_API_TOKEN = secrets.CLOUDFLARE_API_TOKEN;
  }
  if (config?.cloudflare?.accountId) {
    env.CLOUDFLARE_ACCOUNT_ID = config.cloudflare.accountId;
  }
  return env;
}

function runWrangler(wrangler, args, { secrets = {}, config = {}, input, inherit = false } = {}) {
  const fullArgs = [...wrangler.prefixArgs, ...args];
  return spawnSync(wrangler.cmd, fullArgs, {
    env: wranglerEnv(secrets, config),
    encoding: 'utf8',
    input,
    stdio: inherit ? 'inherit' : ['pipe', 'pipe', 'pipe'],
  });
}

function extractJson(text) {
  if (!text) return null;
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Strip any wrangler banner/log lines before the first JSON bracket
    const startObj = trimmed.indexOf('{');
    const startArr = trimmed.indexOf('[');
    let start = -1;
    if (startObj !== -1 && startArr !== -1) start = Math.min(startObj, startArr);
    else start = Math.max(startObj, startArr);
    if (start === -1) return null;
    try {
      return JSON.parse(trimmed.slice(start));
    } catch {
      return null;
    }
  }
}

function parseWhoamiAccounts(output) {
  const accounts = [];
  // Matches table rows like: │ Account Name │ 0123456789abcdef0123456789abcdef │
  const lineRe = /[│|]\s*([^│|]+?)\s*[│|]\s*([a-f0-9]{32})\s*[│|]/gi;
  let m;
  while ((m = lineRe.exec(output)) !== null) {
    const name = m[1].trim();
    const id = m[2].trim();
    if (!accounts.some((a) => a.id === id)) {
      accounts.push({ name, id });
    }
  }
  // Fallback for JSON output or bare ID mentions
  if (accounts.length === 0) {
    const idMatch = output.match(/\b([a-f0-9]{32})\b/i);
    if (idMatch) accounts.push({ name: 'Cloudflare Account', id: idMatch[1] });
  }
  return accounts;
}

function checkWranglerAuth(wrangler, secrets, config) {
  const res = runWrangler(wrangler, ['whoami'], { secrets, config });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  if (res.status !== 0 || /not authenticated|please run.*login/i.test(combined)) {
    return { authenticated: false, accounts: [], raw: combined.trim() };
  }
  const emailMatch = combined.match(/associated with the email\s+([^\s.]+@[^\s.]+[^\s]*)/i);
  const accounts = parseWhoamiAccounts(combined);
  return {
    authenticated: true,
    email: emailMatch ? emailMatch[1].replace(/[.,)]+$/, '') : null,
    accounts,
    raw: combined.trim(),
  };
}

function listD1Databases(wrangler, secrets, config) {
  const res = runWrangler(wrangler, ['d1', 'list', '--json'], { secrets, config });
  if (res.status !== 0) {
    return { ok: false, error: (res.stderr || res.stdout || '').trim(), databases: [] };
  }
  const parsed = extractJson(res.stdout);
  if (!Array.isArray(parsed)) {
    return { ok: false, error: 'Could not parse wrangler d1 list output.', databases: [] };
  }
  return { ok: true, databases: parsed };
}

function listR2Buckets(wrangler, secrets, config) {
  const res = runWrangler(wrangler, ['r2', 'bucket', 'list'], { secrets, config });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  if (res.status !== 0) {
    return { ok: false, error: combined.trim(), buckets: [] };
  }
  const names = [];
  for (const line of (res.stdout || '').split(/\r?\n/)) {
    const m = line.match(/^\s*name:\s*(\S+)/i);
    if (m) names.push(m[1]);
  }
  return { ok: true, buckets: names };
}

function hasDeployableApp() {
  const hasWranglerCfg =
    fs.existsSync(path.join(ROOT_DIR, 'wrangler.jsonc')) ||
    fs.existsSync(path.join(ROOT_DIR, 'wrangler.json')) ||
    fs.existsSync(path.join(ROOT_DIR, 'wrangler.toml'));
  const hasMigrations = fs.existsSync(path.join(ROOT_DIR, 'migrations'));
  return { hasWranglerCfg, hasMigrations };
}

// ── Doctor & summary ──────────────────────────────────────────────────────────

function runDoctor() {
  header('1. Local environment check');
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
  if (nodeMajor >= 20) {
    ok(`Node.js v${process.versions.node}`);
  } else {
    fail(`Node.js v${process.versions.node} detected — Node 20+ is required.`);
    return { ok: false, wrangler: null };
  }

  const pnpm = probeCommand('pnpm', ['-v']);
  if (pnpm.found) ok(`pnpm v${pnpm.version}`);
  else {
    fail('pnpm not found. Install it via `corepack enable` or `https://pnpm.io/installation`.');
    return { ok: false, wrangler: null };
  }

  const git = probeCommand('git', ['--version']);
  if (git.found) ok(git.version);
  else warn('git not found (optional for setup, recommended for updates).');

  const ffmpeg = probeCommand('ffmpeg', ['-version']);
  if (ffmpeg.found) ok(`ffmpeg (${ffmpeg.version.split(' ').slice(0, 3).join(' ')})`);
  else warn('ffmpeg not found — needed later by music-cli when importing songs.');

  const ffprobe = probeCommand('ffprobe', ['-version']);
  if (ffprobe.found) ok(`ffprobe (${ffprobe.version.split(' ').slice(0, 3).join(' ')})`);
  else warn('ffprobe not found — needed later by music-cli when importing songs.');

  const wrangler = resolveWrangler();
  if (wrangler.mode === 'local') {
    ok('wrangler (local node_modules)');
  } else if (wrangler.mode === 'global') {
    ok(`wrangler (${wrangler.version})`);
  } else {
    info('wrangler not installed globally — will run via `pnpm dlx wrangler` when needed.');
  }

  // Verify .localify/ is gitignored
  const gitignorePath = path.join(ROOT_DIR, '.gitignore');
  if (fs.existsSync(gitignorePath) && fs.readFileSync(gitignorePath, 'utf8').includes('.localify/')) {
    ok('.localify/ is protected by .gitignore');
  } else {
    warn('.localify/ does NOT appear in .gitignore — add it before committing anything!');
  }

  return { ok: true, wrangler };
}

function printSummary(config, secrets) {
  header('Setup summary (secrets hidden)');
  console.log(`  Instance name   : ${c.bold(config.instanceName || '(unset)')}`);
  const profileLabel =
    config.storage?.profile === 'b2'
      ? 'Profile B — Backblaze B2 (no credit card)'
      : config.storage?.profile === 'r2'
        ? 'Profile A — Cloudflare R2 (card on file)'
        : '(unset)';
  console.log(`  Storage profile : ${profileLabel}`);
  console.log(`  Storage hard cap: ${config.storage?.hardCapMiB ?? 9000} MiB`);

  console.log('');
  console.log(`  ${c.bold('Cloudflare')}`);
  console.log(`    Auth method   : ${config.cloudflare?.authMethod || 'not configured'}`);
  console.log(`    Account ID    : ${config.cloudflare?.accountId || '(pending)'}`);
  console.log(`    D1 database   : ${config.cloudflare?.d1DatabaseName || '(unset)'}${config.cloudflare?.d1DatabaseId ? ` (${config.cloudflare.d1DatabaseId})` : ' (not created yet)'}`);

  if (config.storage?.profile === 'b2') {
    console.log('');
    console.log(`  ${c.bold('Backblaze B2')}`);
    console.log(`    Bucket        : ${config.storage.bucket || '(unset)'}`);
    console.log(`    S3 endpoint   : ${config.storage.endpoint || '(unset)'}`);
    console.log(`    Region        : ${config.storage.region || '(unset)'}`);
    console.log(`    Probe status  : ${config.storage.verifiedAt ? `verified (${config.storage.verifiedAt})` : 'not verified yet'}`);
    console.log(`    Lifecycle rule: ${config.storage.lifecycleStatus || 'not checked'}`);
  } else if (config.storage?.profile === 'r2') {
    console.log('');
    console.log(`  ${c.bold('Cloudflare R2')}`);
    console.log(`    Bucket        : ${config.storage.bucket || '(unset)'}`);
    console.log(`    Status        : ${config.storage.verifiedAt ? `verified (${config.storage.verifiedAt})` : 'not verified yet'}`);
  }

  console.log('');
  console.log(`  ${c.bold('Stored secrets')} ${c.dim('(.localify/secrets.env, chmod 0600)')}`);
  const secretFlags = [
    ['OWNER_RECOVERY_KEY', Boolean(secrets.OWNER_RECOVERY_KEY)],
    ['OWNER_KEY_HASH', Boolean(secrets.OWNER_KEY_HASH)],
    ...(config.cloudflare?.authMethod === 'api-token'
      ? [['CLOUDFLARE_API_TOKEN', Boolean(secrets.CLOUDFLARE_API_TOKEN)]]
      : []),
    ...(config.storage?.profile === 'b2'
      ? [
          ['B2_KEY_ID', Boolean(secrets.B2_KEY_ID)],
          ['B2_APPLICATION_KEY', Boolean(secrets.B2_APPLICATION_KEY)],
        ]
      : []),
  ];
  for (const [name, present] of secretFlags) {
    console.log(`    ${present ? c.green('✓') : c.yellow('·')} ${name} ${present ? c.dim('(set)') : c.dim('(missing)')}`);
  }
  console.log('');
}

function checkCompleteness(config, secrets) {
  const missing = [];
  if (!config.instanceName) missing.push('instanceName');
  if (!config.storage?.profile) missing.push('storage.profile');
  if (!config.storage?.bucket) missing.push('storage.bucket');
  if (config.storage?.profile === 'b2') {
    if (!config.storage.endpoint) missing.push('storage.endpoint');
    if (!secrets.B2_KEY_ID) missing.push('B2_KEY_ID');
    if (!secrets.B2_APPLICATION_KEY) missing.push('B2_APPLICATION_KEY');
  }
  if (!secrets.OWNER_RECOVERY_KEY || !secrets.OWNER_KEY_HASH) {
    missing.push('OWNER_RECOVERY_KEY / OWNER_KEY_HASH');
  }
  return missing;
}

// ── Steps ─────────────────────────────────────────────────────────────────────

async function stepInstanceAndProfile(config, forcedProfile) {
  header('2. Instance & storage profile');
  const instanceName = await askText('Instance name (used for Worker & D1 database)', {
    defaultValue: config.instanceName || 'localify',
    validate: (v) =>
      INSTANCE_NAME_RE.test(v)
        ? null
        : 'Use 1-42 lowercase letters, digits, or hyphens (start/end with letter or digit).',
  });

  console.log('');
  const currentIdx = (forcedProfile || config.storage?.profile) === 'r2' ? 1 : 0;
  const profile = forcedProfile
    ? forcedProfile
    : await askSelect(
        'Choose cloud storage for your audio & cover art:',
        [
          {
            value: 'b2',
            title: 'Profile B — Backblaze B2 (Recommended if no credit card)',
            description: '10 GB free forever, 3x avg monthly storage free egress, no card required for private buckets.',
          },
          {
            value: 'r2',
            title: 'Profile A — Cloudflare R2',
            description: '10 GB free forever, $0 egress, native Worker binding. Requires a credit card on file at Cloudflare.',
          },
        ],
        currentIdx,
      );

  const hardCapStr = await askText(
    'App-level hard storage cap in MiB (stops imports safely below 10 GB free limit)',
    {
      defaultValue: String(config.storage?.hardCapMiB ?? 9000),
      validate: (v) => {
        const n = Number.parseInt(v, 10);
        if (!Number.isInteger(n) || n < 100 || n > 10000) {
          return 'Enter an integer between 100 and 10000 MiB.';
        }
        return null;
      },
    },
  );

  config.instanceName = instanceName;
  config.storage = {
    ...(config.storage?.profile === profile ? config.storage : {}),
    profile,
    hardCapMiB: Number.parseInt(hardCapStr, 10),
  };
  config.cloudflare = {
    ...config.cloudflare,
    d1DatabaseName: config.cloudflare?.d1DatabaseName || `${instanceName}-db`,
  };
  saveConfig(config);
  ok(`Saved instance "${instanceName}" using Profile ${profile === 'b2' ? 'B (Backblaze B2)' : 'A (Cloudflare R2)'}.`);
}

function isStep2Complete(config) {
  return Boolean(
    config.instanceName &&
      (config.storage?.profile === 'b2' || config.storage?.profile === 'r2') &&
      Number.isInteger(config.storage?.hardCapMiB),
  );
}

function isStep3Complete(config, secrets) {
  if (config.cloudflare?.authMethod === 'api-token') {
    return Boolean(secrets.CLOUDFLARE_API_TOKEN && config.cloudflare?.authVerifiedAt);
  }
  if (config.cloudflare?.authMethod === 'wrangler-login') {
    return Boolean(config.cloudflare?.authVerifiedAt);
  }
  return false;
}

function isStep4Complete(config, secrets) {
  if (!config.storage?.bucket || !config.storage?.verifiedAt) return false;
  if (config.storage.profile === 'b2') {
    return Boolean(config.storage.endpoint && secrets.B2_KEY_ID && secrets.B2_APPLICATION_KEY);
  }
  return true;
}

function isStep5Complete(secrets) {
  return Boolean(secrets.OWNER_RECOVERY_KEY && secrets.OWNER_KEY_HASH);
}

async function verifyAuth(wrangler, secrets, config) {
  if (secrets.CLOUDFLARE_API_TOKEN) {
    info('Verifying token directly via Cloudflare REST API...');
    try {
      const res = await verifyCloudflareToken(secrets.CLOUDFLARE_API_TOKEN);
      return res;
    } catch (err) {
      return { authenticated: false, accounts: [], email: null, error: err.message };
    }
  }
  info(
    wrangler.mode === 'dlx'
      ? 'Verifying login via `pnpm dlx wrangler whoami` (first run downloads wrangler — may take ~1 min)...'
      : 'Verifying Cloudflare authentication with `wrangler whoami`...',
  );
  return checkWranglerAuth(wrangler, secrets, config);
}

async function stepCloudflareAuth(config, secrets, wrangler) {
  header('3. Cloudflare authentication (Human handoff #1)');
  console.log('  Cloudflare hosts the Worker API, PWA frontend, and D1 SQLite database.');
  console.log(`  ${c.green('No credit card is required')} for Workers, Static Assets, or D1.`);
  console.log('');

  // Check existing saved auth quickly (REST API for tokens, or local/global wrangler for OAuth).
  const shouldProbeExisting =
    Boolean(secrets.CLOUDFLARE_API_TOKEN) ||
    (wrangler.mode !== 'dlx' && config.cloudflare?.authMethod === 'wrangler-login');

  if (shouldProbeExisting) {
    const existing = await verifyAuth(wrangler, secrets, config);
    if (existing.authenticated) {
      ok(
        `Already signed in to Cloudflare${existing.email ? ` as ${existing.email}` : ''}.`,
      );
      config.cloudflare = {
        ...config.cloudflare,
        authMethod: secrets.CLOUDFLARE_API_TOKEN ? 'api-token' : 'wrangler-login',
        authVerifiedAt: new Date().toISOString(),
      };
      if (existing.accountsError && existing.accounts.length === 0) {
        warn(`Token is active, but could not list accounts (${existing.accountsError}). Ensure "Account Settings: Read" is included.`);
      }
      await pickCloudflareAccount(config, existing.accounts);
      saveConfig(config);
      return { authenticated: true };
    }
    if (secrets.CLOUDFLARE_API_TOKEN) {
      warn(`Saved Cloudflare API Token could not be verified (${existing.error || 'inactive/invalid'}). Please enter a new token below.`);
    }
  }

  console.log(`  ${c.bold('What you need to do:')}`);
  console.log('    1. Create/sign in to a free Cloudflare account (no card needed):');
  console.log(`       ${c.cyan('https://dash.cloudflare.com/sign-up')}`);
  console.log('    2. Verify your email and complete any CAPTCHA / 2FA yourself.');
  console.log('');

  const method = await askSelect(
    'How would you like to connect Cloudflare?',
    [
      {
        value: 'api-token',
        title: 'Scoped Cloudflare API Token (Recommended)',
        description: 'Copy the URL below, create one scoped token, and paste it here (hidden).',
      },
      {
        value: 'wrangler-login',
        title: 'Browser login (wrangler login)',
        description: 'Opens Cloudflare in your browser once so you can click Allow.',
      },
      {
        value: 'skip',
        title: 'Skip for now',
        description: 'Continue to storage & key setup now, and connect Cloudflare on a later run.',
      },
    ],
    0,
  );

  if (method === 'skip') {
    warn('Skipped Cloudflare authentication for now. Re-run `pnpm run setup` when ready.');
    config.cloudflare = { ...config.cloudflare, authMethod: 'pending' };
    delete config.cloudflare.authVerifiedAt;
    saveConfig(config);
    return { authenticated: false };
  }

  if (method === 'wrangler-login') {
    info('Starting `wrangler login` (this may download wrangler via `pnpm dlx` the first time)...');
    const loginRes = runWrangler(wrangler, ['login'], { secrets, config, inherit: true });
    if (loginRes.status !== 0) {
      warn('`wrangler login` did not complete. You can retry later or use an API token.');
      return { authenticated: false };
    }
    delete secrets.CLOUDFLARE_API_TOKEN;
    saveSecrets(secrets);
    config.cloudflare = { ...config.cloudflare, authMethod: 'wrangler-login' };
  } else {
    console.log('');
    console.log(`  ${c.bold('Where to get your Scoped Cloudflare API Token:')}`);
    console.log(`    Open: ${c.cyan('https://dash.cloudflare.com/profile/api-tokens')}`);
    console.log('');
    console.log(`  ${c.bold('Exact steps expected from you:')}`);
    console.log('    1. Click "Create Token"');
    console.log('    2. Enter a Token name (e.g. "localify-setup")');
    console.log(`    3. Under "Policies", click ${c.bold('"Start from scratch" (Custom)')}`);
    console.log('       (New Cloudflare UI shows presets like "Edit Cloudflare Workers";');
    console.log('        "Start from scratch" keeps your token tightly scoped.)');
    console.log('    4. Inside the policy editor, add these permissions:');
    console.log(`       • ${c.bold('Account')}  → ${c.bold('Workers Scripts')}     → ${c.bold('Edit')}`);
    console.log(`       • ${c.bold('Account')}  → ${c.bold('D1')}                  → ${c.bold('Edit')}`);
    console.log(`       • ${c.bold('Account')}  → ${c.bold('Account Settings')}    → ${c.bold('Read')}`);
    if (config.storage?.profile === 'r2') {
      console.log(`       • ${c.bold('Account')}  → ${c.bold('Workers R2 Storage')}  → ${c.bold('Edit')}`);
    }
    console.log(`       • ${c.dim('(Optional) User → User Details → Read (shows your email in verification)')}`);
    console.log('    5. Under "Account Resources", choose "Include" → your account (or "All accounts")');
    console.log('    6. Choose "Token expiration" (e.g. 90 days or No expiration) → create the token');
    console.log(`    7. ${c.bold('Copy the token shown once')} and paste it below (input is hidden as *).`);
    console.log(`       ${c.dim('Saved locally in .localify/secrets.env (chmod 0600) — never paste it in chat.')}`);
    console.log('');
    const token = await askSecret('Cloudflare API Token (hidden input)', {
      existingHint: secrets.CLOUDFLARE_API_TOKEN ? maskHint(secrets.CLOUDFLARE_API_TOKEN) : undefined,
    });
    if (token) {
      secrets.CLOUDFLARE_API_TOKEN = token;
      saveSecrets(secrets);
    }
    config.cloudflare = { ...config.cloudflare, authMethod: 'api-token' };
  }

  const verify = await verifyAuth(wrangler, secrets, config);
  if (!verify.authenticated) {
    delete config.cloudflare.authVerifiedAt;
    saveConfig(config);
    fail(`Could not verify Cloudflare auth${verify.error ? ` (${verify.error})` : ''}. Check your token permissions/login and re-run \`pnpm run setup\`.`);
    return { authenticated: false };
  }

  config.cloudflare.authVerifiedAt = new Date().toISOString();
  ok(`Verified Cloudflare session${verify.email ? ` (${verify.email})` : ''}.`);
  if (verify.accountsError && verify.accounts.length === 0) {
    warn(`Could not auto-fetch Account ID (${verify.accountsError}). Ensure "Account Settings: Read" is granted, or paste Account ID below.`);
  }
  await pickCloudflareAccount(config, verify.accounts);
  saveConfig(config);
  return { authenticated: true };
}

async function pickCloudflareAccount(config, accounts) {
  if (!accounts || accounts.length === 0) {
    const manual = await askText('Cloudflare Account ID (32 hex chars, optional — Enter to skip)', {
      defaultValue: config.cloudflare?.accountId || '',
      allowEmpty: true,
      validate: (v) => (!v || /^[a-f0-9]{32}$/i.test(v) ? null : 'Expected a 32-character hex Account ID.'),
    });
    if (manual) config.cloudflare.accountId = manual.toLowerCase();
    return;
  }

  if (accounts.length === 1) {
    config.cloudflare.accountId = accounts[0].id;
    ok(`Using Cloudflare account: ${accounts[0].name} (${accounts[0].id})`);
    return;
  }

  const defaultIdx = Math.max(
    0,
    accounts.findIndex((a) => a.id === config.cloudflare?.accountId),
  );
  const picked = await askSelect(
    'Multiple Cloudflare accounts found — which one should Localify use?',
    accounts.map((a) => ({ value: a.id, title: `${a.name} (${a.id})` })),
    defaultIdx,
  );
  config.cloudflare.accountId = picked;
}

async function stepBackblazeB2(config, secrets) {
  header('4. Backblaze B2 storage setup (Human handoff #2 — no card)');
  console.log(`  ${c.bold('Where to go (no credit card required for private buckets):')}`);
  console.log(`    Sign up (new account): ${c.cyan('https://www.backblaze.com/sign-up/cloud-storage')}`);
  console.log(`    Log in (existing)    : ${c.cyan('https://secure.backblaze.com/user_signin.htm')}`);
  console.log(`    Buckets page         : ${c.cyan('https://secure.backblaze.com/b2_buckets.htm')}`);
  console.log(`    Application Keys page: ${c.cyan('https://secure.backblaze.com/app_keys.htm')}`);
  console.log('');
  console.log(`  ${c.bold('Exact steps expected from you (~2-3 min):')}`);
  console.log('    1. Sign up / log in and verify your email (complete any CAPTCHA / 2FA yourself).');
  console.log('    2. Open B2 Cloud Storage → Buckets → "Create a Bucket":');
  console.log(`       • Bucket Unique Name: e.g. ${c.bold(`${config.instanceName}-media`)} (globally unique)`);
  console.log(`       • Files in Bucket   : ${c.bold('Private')} (important!)`);
  console.log(`       • After creating, copy the bucket's ${c.bold('Endpoint')} (looks like s3.us-west-004.backblazeb2.com)`);
  console.log('       • Optional (recommended): under Lifecycle Settings, pick');
  console.log('         "Keep only the last version of the file" so deleted songs do not use your 10 GB.');
  console.log('    3. Open Application Keys → "Add a New Application Key":');
  console.log(`       • Name of Key           : e.g. ${c.bold('localify-storage')}`);
  console.log('       • Allow access to Bucket: select ONLY your new bucket');
  console.log('       • Type of Access        : Read and Write');
  console.log(`       • Copy ${c.bold('keyID')} and ${c.bold('applicationKey')} (applicationKey is shown only once!)`);
  console.log('');
  console.log(`  ${c.dim('We will prompt you for Bucket Name, Endpoint, keyID, and applicationKey below.')}`);
  console.log(`  ${c.dim('Secrets stay strictly on this machine inside .localify/secrets.env (chmod 0600).')}`);
  console.log('');

  const configureNow = await askConfirm('Do you have your Backblaze B2 bucket & key ready to enter now?', true);
  if (!configureNow) {
    warn('Skipped Backblaze B2 credentials for now. Re-run `pnpm run setup` when ready.');
    return;
  }

  const bucket = await askText('B2 Bucket Name', {
    defaultValue: config.storage?.bucket || `${config.instanceName}-media`,
    validate: (v) =>
      BUCKET_NAME_RE.test(v)
        ? null
        : 'Bucket name should be 6-63 lowercase letters, digits, hyphens, or dots.',
  });

  let endpointInfo = null;
  await askText('B2 S3 Endpoint (e.g. s3.us-west-004.backblazeb2.com)', {
    defaultValue: config.storage?.endpoint || '',
    validate: (v) => {
      const parsed = normalizeB2Endpoint(v);
      if (!parsed) {
        return 'Expected format: s3.<region>.backblazeb2.com (you can paste with or without https://).';
      }
      endpointInfo = parsed;
      return null;
    },
  });

  const keyIdInput = await askSecret('B2 keyID (hidden input)', {
    existingHint: secrets.B2_KEY_ID ? maskHint(secrets.B2_KEY_ID) : undefined,
  });
  const appKeyInput = await askSecret('B2 applicationKey (hidden input)', {
    existingHint: secrets.B2_APPLICATION_KEY ? maskHint(secrets.B2_APPLICATION_KEY) : undefined,
  });

  const keyId = keyIdInput || secrets.B2_KEY_ID;
  const applicationKey = appKeyInput || secrets.B2_APPLICATION_KEY;

  config.storage.bucket = bucket;
  config.storage.endpoint = endpointInfo.endpoint;
  config.storage.region = endpointInfo.region;
  secrets.B2_KEY_ID = keyId;
  secrets.B2_APPLICATION_KEY = applicationKey;
  saveConfig(config);
  saveSecrets(secrets);

  console.log('');
  info('Running live Backblaze B2 probe (PUT → privacy check → Range 206 GET → DELETE cleanup)...');
  try {
    const probe = await testB2Bucket({
      endpoint: endpointInfo.endpoint,
      region: endpointInfo.region,
      bucket,
      keyId,
      applicationKey,
    });

    if (probe.putOk) ok('Write permission verified (PUT probe succeeded)');
    if (probe.privateConfirmed) ok('Bucket privacy verified (unauthenticated GET blocked)');
    if (probe.rangeOk) ok('HTTP byte-Range read verified (206 Partial Content exact match)');
    if (probe.deleteOk) ok('Delete cleanup verified (probe object removed)');

    for (const err of probe.errors) fail(err);

    if (probe.putOk && probe.privateConfirmed && probe.rangeOk && probe.deleteOk) {
      config.storage.verifiedAt = new Date().toISOString();
    } else {
      delete config.storage.verifiedAt;
    }
  } catch (err) {
    fail(`B2 probe encountered an error: ${err.message}`);
    delete config.storage.verifiedAt;
  }

  // Native B2 API check: verify key scoping & hidden-version cleanup rule
  info('Checking B2 key scoping & hidden-version lifecycle rule...');
  try {
    const lc = await inspectAndConfigureB2Lifecycle({ keyId, applicationKey, bucket });
    if (!lc.ok) {
      warn(`Could not inspect lifecycle rule (${lc.reason}).`);
      config.storage.lifecycleStatus = 'check-failed';
    } else {
      if (lc.isBucketScoped) {
        ok(`Key is properly scoped to bucket "${lc.restrictedToBucket}".`);
      } else {
        warn('This key is NOT restricted to a single bucket. Consider creating a bucket-scoped key.');
      }

      if (lc.lifecycleStatus === 'already-configured') {
        ok('Lifecycle rule already purges hidden/deleted versions.');
        config.storage.lifecycleStatus = 'already-configured';
      } else if (lc.lifecycleStatus === 'configured-now') {
        ok('Automatically set lifecycle rule: purge hidden/deleted versions after 1 day.');
        config.storage.lifecycleStatus = 'configured-now';
      } else {
        warn(
          'Your scoped key cannot update lifecycle rules via API (that is normal and safe).',
        );
        info(
          'In Backblaze dashboard → your bucket → Lifecycle Settings → choose "Keep only the last version of the file" (so deleted songs do not eat your 10 GB free cap).',
        );
        config.storage.lifecycleStatus = 'needs-manual-dashboard-setting';
      }
    }
  } catch (err) {
    warn(`Lifecycle check skipped: ${err.message}`);
    config.storage.lifecycleStatus = 'check-skipped';
  }

  saveConfig(config);
}

async function stepCloudflareR2(config, secrets, wrangler, cfAuthenticated) {
  header('4. Cloudflare R2 storage setup (Profile A)');
  console.log(`  ${c.yellow('Reminder:')} Cloudflare R2 requires a payment method on file for verification,`);
  console.log('  even though usage inside 10 GB / 1M writes / 10M reads stays $0.');
  console.log('');

  const bucket = await askText('R2 Bucket Name', {
    defaultValue: config.storage?.bucket || `${config.instanceName}-media`,
    validate: (v) =>
      R2_BUCKET_RE.test(v)
        ? null
        : 'R2 bucket names must be 3-63 lowercase letters, digits, or hyphens.',
  });
  config.storage.bucket = bucket;
  saveConfig(config);

  if (!cfAuthenticated) {
    warn('Cloudflare is not authenticated yet; will check/create the R2 bucket once logged in.');
    return;
  }

  info(`Checking R2 buckets in your Cloudflare account...`);
  const useApi = Boolean(secrets.CLOUDFLARE_API_TOKEN && config.cloudflare?.accountId);
  const list = useApi
    ? await listR2BucketsApi(secrets.CLOUDFLARE_API_TOKEN, config.cloudflare.accountId)
    : listR2Buckets(wrangler, secrets, config);
  if (!list.ok) {
    fail(`Could not list R2 buckets: ${list.error.split(/\r?\n/)[0]}`);
    info('Make sure R2 is enabled on your Cloudflare dashboard (Storage & Databases → R2).');
    return;
  }

  if (list.buckets.includes(bucket)) {
    ok(`R2 bucket "${bucket}" already exists.`);
    config.storage.verifiedAt = new Date().toISOString();
    saveConfig(config);
    return;
  }

  const shouldCreate = await askConfirm(`Create new private R2 bucket "${bucket}" now?`, true);
  if (!shouldCreate) {
    warn(`Skipped creating R2 bucket "${bucket}".`);
    return;
  }

  const createRes = useApi
    ? await createR2BucketApi(secrets.CLOUDFLARE_API_TOKEN, config.cloudflare.accountId, bucket)
    : (() => {
        const r = runWrangler(wrangler, ['r2', 'bucket', 'create', bucket], { secrets, config });
        return { ok: r.status === 0, error: (r.stderr || r.stdout || '').trim() };
      })();
  if (createRes.ok) {
    ok(`Created R2 bucket "${bucket}".`);
    config.storage.verifiedAt = new Date().toISOString();
    saveConfig(config);
  } else {
    fail(`Failed to create R2 bucket: ${createRes.error}`);
  }
}

async function stepSecurityKeys(secrets) {
  header('5. Security keys (owner recovery key)');
  let generatedNow = false;

  if (secrets.OWNER_RECOVERY_KEY && secrets.OWNER_KEY_HASH) {
    ok('Owner recovery key already exists in .localify/secrets.env.');
    const rotate = await askConfirm('Generate a NEW owner recovery key (invalidates the old one)?', false);
    if (!rotate) return;
  }

  const recoveryKey = generateRecoveryKey();
  const hash = sha256Hex(recoveryKey);
  secrets.OWNER_RECOVERY_KEY = recoveryKey;
  secrets.OWNER_KEY_HASH = hash;
  saveSecrets(secrets);
  generatedNow = true;

  if (generatedNow) {
    console.log('');
    ok('Generated 256-bit owner recovery key (stored in .localify/secrets.env, chmod 0600).');
    console.log(`  ${c.yellow('Save this in your password manager (the Worker only stores its SHA-256 hash):')}`);
    console.log('');
    console.log(`    ${c.bold(recoveryKey)}`);
    console.log('');
    await waitForEnter('Press Enter once you have noted/saved it (or know it is in .localify/secrets.env)');
  }
}

async function stepProvision(config, secrets, wrangler, cfAuthenticated) {
  header('6. Cloudflare provisioning & deployment');
  const { hasWranglerCfg, hasMigrations } = hasDeployableApp();

  if (!cfAuthenticated) {
    info('Cloudflare auth is pending — skipping D1 creation & deployment.');
    return;
  }

  // Provision D1 database (safe & idempotent even before app code exists!)
  const dbName = config.cloudflare?.d1DatabaseName || `${config.instanceName}-db`;
  config.cloudflare.d1DatabaseName = dbName;

  info(`Checking D1 database "${dbName}"...`);
  const useApi = Boolean(secrets.CLOUDFLARE_API_TOKEN && config.cloudflare?.accountId);
  const list = useApi
    ? await listD1DatabasesApi(secrets.CLOUDFLARE_API_TOKEN, config.cloudflare.accountId)
    : listD1Databases(wrangler, secrets, config);
  if (!list.ok) {
    warn(`Could not list D1 databases: ${list.error.split(/\r?\n/)[0]}`);
  } else {
    const existing = list.databases.find((d) => d.name === dbName);
    if (existing) {
      config.cloudflare.d1DatabaseId = existing.uuid || existing.id;
      ok(`D1 database "${dbName}" already exists (${config.cloudflare.d1DatabaseId}).`);
      saveConfig(config);
    } else {
      const shouldCreate = await askConfirm(`Create Cloudflare D1 database "${dbName}" now?`, true);
      if (shouldCreate) {
        if (useApi) {
          const created = await createD1DatabaseApi(
            secrets.CLOUDFLARE_API_TOKEN,
            config.cloudflare.accountId,
            dbName,
          );
          if (!created.ok) {
            fail(`Failed to create D1 database: ${created.error}`);
          } else {
            if (created.database?.uuid) {
              config.cloudflare.d1DatabaseId = created.database.uuid;
            }
            ok(`Created D1 database "${dbName}"${config.cloudflare.d1DatabaseId ? ` (${config.cloudflare.d1DatabaseId})` : ''}.`);
            saveConfig(config);
          }
        } else {
          const createRes = runWrangler(wrangler, ['d1', 'create', dbName], { secrets, config });
          if (createRes.status !== 0) {
            fail(`Failed to create D1 database: ${(createRes.stderr || createRes.stdout || '').trim()}`);
          } else {
            const refreshed = listD1Databases(wrangler, secrets, config);
            const created = refreshed.ok ? refreshed.databases.find((d) => d.name === dbName) : null;
            if (created) {
              config.cloudflare.d1DatabaseId = created.uuid || created.id;
            }
            ok(`Created D1 database "${dbName}"${config.cloudflare.d1DatabaseId ? ` (${config.cloudflare.d1DatabaseId})` : ''}.`);
            saveConfig(config);
          }
        }
      } else {
        info(`Skipped creating D1 database "${dbName}".`);
      }
    }
  }

  if (!hasWranglerCfg) {
    console.log('');
    info('Worker/PWA app files (wrangler.jsonc / migrations/) are not in this repo yet.');
    info('Everything needed for Milestone 0/1 is saved cleanly in .localify/.');
    return;
  }

  // Prefer Cloudflare REST API scripts when an API token is configured —
  // they read .localify/config.json and .localify/secrets.env directly (no wrangler download
  // and no need to edit wrangler.jsonc with your real D1 ID or bucket).
  if (useApi) {
    const migrateScript = path.join(ROOT_DIR, 'scripts', 'migrate-d1.mjs');
    const deployScript = path.join(ROOT_DIR, 'scripts', 'deploy-worker.mjs');

    if (hasMigrations && fs.existsSync(migrateScript)) {
      const applyMig = await askConfirm('Apply D1 SQL migrations to remote database?', true);
      if (applyMig) {
        const migRes = spawnSync(process.execPath, [migrateScript], { stdio: 'inherit' });
        if (migRes.status === 0) ok('D1 migrations applied.');
        else fail('D1 migrations failed. You can retry with: pnpm run db:migrate');
      }
    }

    if (fs.existsSync(deployScript)) {
      const shouldDeploy = await askConfirm('Deploy Worker + Static Assets + secrets now?', true);
      if (shouldDeploy) {
        const deployRes = spawnSync(process.execPath, [deployScript], { stdio: 'inherit' });
        if (deployRes.status === 0) ok('Deployed Localify Worker + PWA!');
        else fail('Deploy failed. You can retry with: pnpm run deploy');
      }
    }
    return;
  }

  // Wrangler OAuth fallback: ensure wrangler.jsonc no longer has placeholder IDs/buckets.
  const wranglerCfgPath = path.join(ROOT_DIR, 'wrangler.jsonc');
  if (fs.existsSync(wranglerCfgPath)) {
    const rawCfg = fs.readFileSync(wranglerCfgPath, 'utf8');
    if (rawCfg.includes('<YOUR_')) {
      console.log('');
      warn('wrangler.jsonc still contains placeholder values (<YOUR_...>).');
      info('For zero-config deployment without editing wrangler.jsonc, re-run setup with a Cloudflare API token:');
      info('  pnpm run setup --from 2');
      info('Or replace the placeholders in wrangler.jsonc with values from .localify/config.json before running wrangler.');
      return;
    }
  }

  // When app code exists and wrangler.jsonc is configured, run migrations, upload Worker secrets (via stdin), and deploy
  if (hasMigrations) {
    const applyMig = await askConfirm('Apply D1 SQL migrations to remote database?', true);
    if (applyMig) {
      const migRes = runWrangler(wrangler, ['d1', 'migrations', 'apply', dbName, '--remote'], {
        secrets,
        config,
        inherit: true,
      });
      if (migRes.status === 0) ok('D1 migrations applied.');
      else fail('D1 migrations failed.');
    }
  }

  const pushSecrets = await askConfirm('Upload secrets to Cloudflare Worker via wrangler secret put (stdin)?', true);
  if (pushSecrets) {
    const pairs = [
      ['OWNER_KEY_HASH', secrets.OWNER_KEY_HASH],
      ...(config.storage?.profile === 'b2'
        ? [
            ['B2_KEY_ID', secrets.B2_KEY_ID],
            ['B2_APPLICATION_KEY', secrets.B2_APPLICATION_KEY],
          ]
        : []),
    ].filter(([, val]) => Boolean(val));

    for (const [name, value] of pairs) {
      const secRes = runWrangler(wrangler, ['secret', 'put', name], {
        secrets,
        config,
        input: `${value}\n`,
      });
      if (secRes.status === 0) ok(`Uploaded Worker secret: ${name}`);
      else fail(`Failed to upload secret ${name}: ${(secRes.stderr || secRes.stdout || '').trim()}`);
    }
  }

  const shouldDeploy = await askConfirm('Deploy Worker + Static Assets now?', true);
  if (shouldDeploy) {
    const deployRes = runWrangler(wrangler, ['deploy'], {
      secrets,
      config,
      inherit: true,
    });
    if (deployRes.status === 0) ok('Deployed Localify Worker + PWA!');
    else fail('Deploy failed.');
  }
}

// ── Entrypoint ────────────────────────────────────────────────────────────────

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  console.log('');
  console.log(c.bold('🎵 Localify Setup Wizard'));
  console.log(c.dim('   Self-hosted, free-tier personal music PWA bootstrap'));

  if (opts.reset) {
    if (!fs.existsSync(STATE_DIR)) {
      info('No .localify/ directory found — nothing to reset.');
      return;
    }
    const yes = await askConfirm(
      'Delete .localify/config.json and .localify/secrets.env? (Cloud resources are NOT deleted)',
      false,
    );
    if (!yes) {
      info('Reset cancelled.');
      return;
    }
    fs.rmSync(STATE_DIR, { recursive: true, force: true });
    ok('Cleared local .localify/ configuration and secrets.');
    return;
  }

  const doctor = runDoctor();
  if (!doctor.ok) {
    process.exitCode = 1;
    return;
  }

  const config = loadConfig();
  const secrets = loadSecrets();

  if (opts.check || opts.nonInteractive) {
    printSummary(config, secrets);
    const missing = checkCompleteness(config, secrets);
    if (missing.length > 0) {
      warn(`Incomplete setup — missing: ${missing.join(', ')}`);
      if (opts.nonInteractive) process.exitCode = 1;
    } else {
      ok('All required local configuration and secrets are present.');
    }
    return;
  }

  const forceFrom = opts.fromStep;
  const shouldRun = (stepNum, alreadyDone) => {
    if (forceFrom !== null) return stepNum >= forceFrom;
    return !alreadyDone;
  };

  let skippedAny = false;

  if (shouldRun(2, isStep2Complete(config) && !opts.profile)) {
    await stepInstanceAndProfile(config, opts.profile);
  } else {
    skippedAny = true;
    const prof = config.storage.profile === 'b2' ? 'Profile B (Backblaze B2)' : 'Profile A (Cloudflare R2)';
    header('2. Instance & storage profile');
    ok(`Saved — ${config.instanceName}, ${prof}, ${config.storage.hardCapMiB} MiB cap`);
  }

  let cfState = { authenticated: false };
  if (opts.skipProvision) {
    info('Skipped Cloudflare auth (--skip-provision).');
  } else if (shouldRun(3, isStep3Complete(config, secrets))) {
    cfState = await stepCloudflareAuth(config, secrets, doctor.wrangler);
  } else {
    skippedAny = true;
    header('3. Cloudflare authentication (Human handoff #1)');
    ok(
      `Saved — ${config.cloudflare.authMethod}${config.cloudflare.accountId ? ` (${config.cloudflare.accountId})` : ''}`,
    );
    cfState = { authenticated: true };
  }

  if (shouldRun(4, isStep4Complete(config, secrets))) {
    if (config.storage.profile === 'b2') {
      await stepBackblazeB2(config, secrets);
    } else {
      await stepCloudflareR2(config, secrets, doctor.wrangler, cfState.authenticated);
    }
  } else {
    skippedAny = true;
    const label = config.storage.profile === 'b2' ? 'Backblaze B2' : 'Cloudflare R2';
    header(`4. ${label} storage setup`);
    ok(`Saved & verified — bucket "${config.storage.bucket}"`);
  }

  if (shouldRun(5, isStep5Complete(secrets))) {
    await stepSecurityKeys(secrets);
  } else {
    skippedAny = true;
    header('5. Security keys (owner recovery key)');
    ok('Saved — OWNER_RECOVERY_KEY & OWNER_KEY_HASH present in .localify/secrets.env');
  }

  if (opts.skipProvision) {
    info('Skipped provisioning (--skip-provision).');
  } else {
    await stepProvision(config, secrets, doctor.wrangler, cfState.authenticated);
  }

  if (skippedAny && forceFrom === null) {
    info('Completed steps were auto-skipped. Use `pnpm run setup --from 2` to change saved answers.');
  }

  printSummary(config, secrets);

  const missing = checkCompleteness(config, secrets);
  if (missing.length === 0) {
    ok(`Local setup complete! Saved in ${c.bold('.localify/')} (gitignored, chmod 0600).`);
  } else {
    warn(`Setup saved partial progress. Still missing: ${missing.join(', ')}`);
    info('Re-run `pnpm run setup` anytime to complete the remaining steps.');
  }

  console.log('');
  console.log(c.bold('Next steps:'));
  console.log('  1. Apply D1 migrations : pnpm run db:migrate');
  console.log('  2. Deploy Worker + PWA : pnpm run deploy');
  console.log('  3. Check config health : pnpm run setup:check');
  console.log('  Do NOT paste any keys or tokens into chat or commit .localify/.');
  console.log('');
}

main().catch((err) => {
  console.error('');
  fail(err.message || String(err));
  process.exit(1);
});
