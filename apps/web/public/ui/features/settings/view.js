import { $, action, fmtBytes, node, toggle } from '../../kit/controls.js';
export { fmtBytes };

export const settingsViews = `
<!-- Offline & Storage Tab -->
<section id="tab-offline" hidden>
  <h1>Downloads</h1>
  <div class="card">
    <h2>Offline listening</h2>
    ${toggle('offline-only-toggle', 'Offline only', 'Only play music saved on this device.')}
    <div class="row">
      <button id="offline-download-all-btn" class="btn primary" type="button">Download all</button>
      <button id="offline-cancel-btn" hidden class="btn" type="button">Cancel downloads</button>
      <button id="clear-cache-btn" class="btn danger" type="button">Clear downloads</button>
    </div>
    <div id="offline-summary" class="muted small"></div>
    <div id="offline-progress-wrap" class="offline-progress" hidden>
      <div id="offline-progress-text" class="small tabular muted" role="status"></div>
      <div class="meter" aria-hidden="true"><span id="offline-progress-fill"></span></div>
    </div>
  </div>

  <div class="card">
    <div class="row between">
      <div>
        <h2>Device storage</h2>
        <div class="muted small">Keep your browser from automatically removing downloads.</div>
      </div>
      <button id="request-persist-btn" class="btn" type="button">Protect downloads</button>
    </div>
    <div class="muted small meter-label">Storage used on this device</div>
    <div class="meter" aria-hidden="true"><span id="storage-meter-fill"></span></div>
    <div class="stats-grid">
      <div class="stat">
        <span>Estimated usage</span>
        <strong id="storage-usage" class="mono tabular">—</strong>
      </div>
      <div class="stat">
        <span>Quota</span>
        <strong id="storage-quota" class="mono tabular">—</strong>
      </div>
      <div class="stat">
        <span>Persistent storage</span>
        <strong id="storage-persisted">—</strong>
      </div>
      <div class="stat">
        <span>Downloaded tracks</span>
        <strong id="cached-tracks-count" class="mono tabular">0 / 0</strong>
      </div>
    </div>
    <div id="storage-msg" role="alert" class="inline-msg" hidden></div>
  </div>

  <details class="card">
    <summary>Advanced playback settings</summary>
    ${toggle('blob-fallback-toggle', 'Compatibility mode', 'Try this if downloaded music skips or won’t play.')}
    <div class="row between">
      <h3>Playback diagnostics</h3>
      <span id="sw-pill" class="pill">Checking…</span>
      <button id="refresh-stats-btn" class="btn" type="button">Refresh</button>
    </div>
    <div id="sw-stats-grid" class="stats-grid"></div>
  </details>
</section>

<!-- Account / Usage / Devices Tab -->
<section id="tab-account" hidden>
  <h1>Account</h1>
  <div class="card">
    <div class="row between">
      <div>
        <h2>This device</h2>
        <div id="session-info" class="muted"></div>
      </div>
      <button id="logout-btn" class="btn danger" type="button">Sign out</button>
    </div>
    <label class="clear-choice small muted">
      <input id="logout-clear-cache" type="checkbox" checked />
      Clear private media &amp; artwork cache when signing out
    </label>
  </div>

  <div class="card">
    <h2>Library storage</h2>
    <div id="usage-grid" class="stats-grid"></div>
    <details><summary>Monthly activity</summary><div id="operations-grid" class="stats-grid"></div></details>
  </div>

  <div class="card" id="pair-agent-card">
    <h2>Pair an agent</h2>
    <p class="muted small">
      Enter the 8-character code displayed by <span class="mono">pnpm run cli pair</span> to review and approve access.
    </p>
    <form id="pair-lookup-form" class="row">
      <input
        id="pair-code-input"
        class="input mono"
        type="text"
        maxlength="12"
        placeholder="XXXX-XXXX"
        autocomplete="off"
        autocapitalize="characters"
        spellcheck="false"
        aria-label="Pairing code"
      />
      <button id="pair-lookup-btn" class="btn primary" type="submit">Review access</button>
    </form>
    <div id="pair-msg" role="alert" class="inline-msg" hidden></div>
    <div id="pair-preview" class="pair-preview" hidden>
      <div class="row between">
        <div>
          <strong id="pair-device-name"></strong>
          <div id="pair-expires" class="muted small"></div>
        </div>
        <span id="pair-preview-code" class="pill accent mono"></span>
      </div>
      <div class="small muted">
        Select scopes to grant. Sensitive scopes are unchecked by default.
      </div>
      <div id="pair-scopes-list" class="pair-scopes"></div>
      <div class="row">
        <button id="pair-approve-btn" class="btn primary" type="button">Approve</button>
        <button id="pair-deny-btn" class="btn danger" type="button">Deny</button>
      </div>
    </div>
  </div>

  <div class="card">
    <div class="row between">
      <h2>Connected devices</h2>
      <button id="refresh-account-btn" class="btn" type="button">Refresh</button>
    </div>
    <div id="devices-list"></div>
  </div>

  <details class="card">
    <summary>Server diagnostics</summary>
    <div id="session-library" class="muted small"></div>
    <span id="health-pill" class="pill"></span>
    <pre id="health-json" class="mono muted small"></pre>
  </details>
</section>`;

export function renderStats(id, rows) {
  $(id).replaceChildren(...rows.map(([label, value]) => {
    const stat = node('div', 'stat');
    stat.append(node('span', '', label), node('strong', 'tabular', value));
    return stat;
  }));
}

export function renderDevices(devices, error, revoke) {
  const list = $('devices-list');
  if (!devices?.length) {
    list.replaceChildren(node('p', 'muted', error || 'No connected devices.'));
    return;
  }
  list.replaceChildren(...devices.map(device => {
    const row = node('div', 'row between device-row');
    const info = node('div', '');
    const state = device.revokedAt ? 'revoked' : device.current ? 'current' : 'active';
    info.append(node('strong', '', device.name || 'Unnamed device'),
      node('div', 'muted small', device.kind + ' · ' + state));
    row.append(info);
    if (!device.revokedAt) {
      row.append(action(device.current ? 'Revoke and sign out' : 'Revoke', () => revoke(device), 'btn danger'));
    }
    return row;
  }));
}

export function renderPairing(pairing, SENSITIVE_SCOPE_SET, SCOPE_DESCRIPTIONS) {
  const preview = $('pair-preview');
  if (!pairing) {
    preview.hidden = true;
    $('pair-scopes-list').replaceChildren();
    return;
  }

  $('pair-device-name').textContent = pairing.deviceName || 'Agent CLI';
  $('pair-preview-code').textContent = pairing.userCode || '';
  const secsLeft = Math.max(0, Math.round((Number(pairing.expiresAt) - Date.now()) / 1000));
  const mins = Math.floor(secsLeft / 60);
  const secs = secsLeft % 60;
  $('pair-expires').textContent = secsLeft > 0
    ? `Expires in ${mins}:${String(secs).padStart(2, '0')} (${new Date(pairing.expiresAt).toLocaleTimeString()})`
    : 'Expired';

  const scopesEl = $('pair-scopes-list');
  const frag = document.createDocumentFragment();
  const requested = Array.isArray(pairing.requestedScopes) ? pairing.requestedScopes : [];
  for (const scope of requested) {
    const isSensitive = SENSITIVE_SCOPE_SET.has(scope);
    const label = document.createElement('label');
    label.className = `pair-scope-row${isSensitive ? ' sensitive' : ''}`;

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = scope;
    cb.dataset.scope = scope;
    // Least privilege: sensitive scopes are ALWAYS unchecked by default
    cb.checked = !isSensitive;

    const meta = document.createElement('div');
    meta.className = 'pair-scope-meta';

    const head = document.createElement('div');
    head.className = 'pair-scope-head';

    const name = document.createElement('span');
    name.className = 'mono small';
    name.textContent = scope;
    head.appendChild(name);

    if (isSensitive) {
      const caution = document.createElement('span');
      caution.className = 'pair-caution';
      caution.textContent = 'Sensitive';
      head.appendChild(caution);
    }

    const desc = document.createElement('div');
    desc.className = 'muted small';
    desc.textContent = SCOPE_DESCRIPTIONS[scope] || 'Requested permission scope.';

    meta.append(head, desc);
    label.append(cb, meta);
    frag.appendChild(label);
  }
  scopesEl.replaceChildren(frag);
  preview.hidden = false;
}

export function setSwBadge(text, cls = '') {
  const pill = $('sw-pill');
  pill.textContent = text;
  pill.className = `pill ${cls}`.trim();
}

export function renderHealth(ok, data) {
  const pill = $('health-pill');
  const loginHealth = $('login-health');
  if (ok && data.ok) {
    const label = `OK · ${String(data.storageProfile || 'storage').toUpperCase()}`;
    pill.textContent = label;
    pill.className = 'pill ok';
    loginHealth.textContent = 'Server connected';
  } else {
    pill.textContent = ok ? 'Degraded' : 'Offline';
    pill.className = `pill ${ok ? 'warn' : 'err'}`;
    loginHealth.textContent = ok ? 'Instance degraded' : 'Offline';
  }
  $('health-json').textContent = JSON.stringify(data, null, 2);
}

export function renderSession(sessionInfo, libraryId) {
  $('session-library').textContent = '';
  if (sessionInfo) {
    $('session-info').textContent = `${sessionInfo.name} · Signed in until ${new Date(sessionInfo.expiresAt).toLocaleDateString()}`;
    $('session-library').textContent = `Library ID · ${libraryId}`;
  } else $('session-info').textContent = 'Offline';
}

export function renderOffline(settings) {
  $('offline-only-toggle').checked = settings.offlineOnly;
  $('offline-pill').hidden = !settings.offlineOnly;
  $('blob-fallback-toggle').checked = settings.blobFallback;
}

export function renderPersistence(persisted) {
  $('storage-persisted').textContent = persisted == null ? 'Unavailable' : persisted ? 'Granted' : 'Not granted';
  $('request-persist-btn').disabled = Boolean(persisted);
}

export function renderStorageMeter(usage, quota) {
  if (usage == null) {
    $('storage-usage').textContent = 'Unavailable';
    return;
  }
  $('storage-usage').textContent = fmtBytes(usage);
  $('storage-quota').textContent = quota > 0 ? fmtBytes(quota) : '—';
  const pct = quota > 0 ? Math.min(100, (usage / quota) * 100) : 0;
  $('storage-meter-fill').style.width = `${pct}%`;
}

export function renderDownloadSummary(complete, partial, total) {
  $('cached-tracks-count').textContent = `${complete} / ${total}`;
  $('offline-summary').textContent = `${complete} complete, ${partial} partial, ${total - complete - partial} not downloaded.`;
}

export function renderDownloads(info) {
  const busy = info.active + info.pending > 0;
  $('offline-cancel-btn').hidden = !busy;
  const banner = $('queue-banner');
  const offlineWrap = $('offline-progress-wrap');
  if (!busy) {
    banner.hidden = true;
    if (offlineWrap) offlineWrap.hidden = true;
    return;
  }
  const totalTracks = info.totalTracks || (info.active + info.pending);
  const completedTracks = info.completedTracks || 0;
  const pct = Number.isFinite(info.pct) ? Math.max(0, Math.min(100, info.pct)) : 0;
  let text;
  if (info.hasBytes && info.totalBytes > 0) {
    const scope = totalTracks > 1 ? `${Math.min(totalTracks, completedTracks + 1)} of ${totalTracks} · ` : '';
    text = `Downloading ${scope}${pct}% (${fmtBytes(info.bytesDone)} / ${fmtBytes(info.totalBytes)} · ${fmtBytes(info.remainingBytes)} left)`;
  } else if (pct > 0) {
    const scope = totalTracks > 1 ? `${Math.min(totalTracks, completedTracks + 1)} of ${totalTracks} · ` : '';
    text = `Downloading ${scope}${pct}%`;
  } else {
    text = `Downloading ${info.active} active, ${info.pending} queued…`;
  }
  banner.hidden = false;
  $('queue-banner-text').textContent = text;
  const fill = $('queue-banner-fill');
  if (fill) fill.style.width = `${pct}%`;
  if (offlineWrap) {
    offlineWrap.hidden = false;
    $('offline-progress-text').textContent = text;
    $('offline-progress-fill').style.width = `${pct}%`;
  }
}

export function selectedScopes() {
  return Array.from($('pair-scopes-list').querySelectorAll('input:checked'), input => input.value);
}
