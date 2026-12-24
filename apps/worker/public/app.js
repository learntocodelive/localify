const $ = (id) => document.getElementById(id);
let csrfToken = null;

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

async function api(path, opts = {}) {
  const headers = new Headers(opts.headers || {});
  if (opts.body !== undefined) headers.set('content-type', 'application/json');
  if (csrfToken && opts.method && opts.method !== 'GET' && opts.method !== 'HEAD') {
    headers.set('x-csrf-token', csrfToken);
  }
  const res = await fetch(`/api/v1${path}`, {
    ...opts,
    headers,
    credentials: 'same-origin',
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

async function loadHealth() {
  const { ok, data } = await api('/health');
  const pill = $('health-pill');
  if (ok && data.ok) {
    pill.textContent = `OK · ${data.storageProfile.toUpperCase()}`;
    pill.className = 'pill';
  } else {
    pill.textContent = 'Degraded';
    pill.className = 'pill err';
  }
  $('health-info').textContent = JSON.stringify(data, null, 2);
}

async function loadDashboard() {
  const sess = await api('/auth/session');
  if (!sess.ok) {
    csrfToken = null;
    $('login-card').hidden = false;
    $('dashboard-card').hidden = true;
    return;
  }
  csrfToken = sess.data.csrfToken;
  $('login-card').hidden = true;
  $('dashboard-card').hidden = false;
  $('session-info').textContent = `Device: ${sess.data.session.name} · Library: ${sess.data.libraryId} · Expires: ${new Date(sess.data.session.expiresAt).toLocaleDateString()}`;

  const [usageRes, devRes] = await Promise.all([api('/usage'), api('/devices')]);
  if (usageRes.ok) {
    const u = usageRes.data;
    $('usage-grid').innerHTML = `
      <div class="stat"><span>Storage Used</span><strong class="mono">${fmtBytes(u.storage.effectiveBytes)} / ${u.storage.capMiB} MiB</strong></div>
      <div class="stat"><span>Uploads Status</span><strong class="mono">${u.storage.uploadsBlocked ? 'BLOCKED (90%)' : u.storage.warning ? 'WARN (80%)' : 'OK'}</strong></div>
      <div class="stat"><span>Writes (${u.period})</span><strong class="mono">${u.operations.writeOps} / ${u.operations.writeLimit}</strong></div>
      <div class="stat"><span>Reads (${u.period})</span><strong class="mono">${u.operations.readOps} / ${u.operations.readLimit}</strong></div>
    `;
  }

  if (devRes.ok) {
    const list = $('devices-list');
    list.innerHTML = '';
    for (const d of devRes.data.devices) {
      const row = document.createElement('div');
      row.className = 'device';
      const status = d.revokedAt ? 'revoked' : d.current ? 'current' : 'active';
      row.innerHTML = `<div><strong>${d.name}</strong> <span class="muted mono">(${d.kind}, ${status})</span></div>`;
      if (!d.revokedAt) {
        const btn = document.createElement('button');
        btn.className = 'danger';
        btn.type = 'button';
        btn.textContent = d.current ? 'Revoke (Sign Out)' : 'Revoke';
        btn.addEventListener('click', async () => {
          await api(`/devices/${d.id}`, { method: 'DELETE' });
          await loadDashboard();
        });
        row.appendChild(btn);
      }
      list.appendChild(row);
    }
  }
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('msg').textContent = 'Signing in…';
  const recoveryKey = $('recovery-key').value.trim();
  const res = await api('/auth/login', {
    method: 'POST',
    body: { recoveryKey, deviceName: navigator.platform || 'Browser' },
  });
  if (!res.ok) {
    $('msg').textContent = res.data?.error?.message || `Login failed (${res.status})`;
    return;
  }
  $('recovery-key').value = '';
  $('msg').textContent = '';
  csrfToken = res.data.csrfToken;
  await loadDashboard();
});

$('logout-btn').addEventListener('click', async () => {
  await api('/auth/logout', { method: 'POST' });
  csrfToken = null;
  await loadDashboard();
});

loadHealth();
loadDashboard();
