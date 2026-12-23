const CF_API_BASE = 'https://api.cloudflare.com/client/v4';

async function cfRequest(path, token, { method = 'GET', body, timeoutMs = 15000 } = {}) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/json',
  };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(`${CF_API_BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json().catch(() => null);
  return { ok: res.ok && json?.success !== false, status: res.status, json };
}

function formatCfError(res) {
  const errs = res.json?.errors;
  if (Array.isArray(errs) && errs.length > 0) {
    return errs.map((e) => (e.code ? `[${e.code}] ${e.message}` : e.message)).join('; ');
  }
  return `HTTP ${res.status}`;
}

/**
 * Verifies a Cloudflare API token directly via REST API (no wrangler download needed).
 * Returns token status, accounts list, and optional email (if User Details: Read was granted).
 */
export async function verifyCloudflareToken(token) {
  const verifyRes = await cfRequest('/user/tokens/verify', token);
  if (!verifyRes.ok || verifyRes.json?.result?.status !== 'active') {
    return {
      authenticated: false,
      error: formatCfError(verifyRes),
      accounts: [],
      email: null,
    };
  }

  let accounts = [];
  let accountsError = null;
  const acctRes = await cfRequest('/accounts?per_page=50', token);
  if (acctRes.ok && Array.isArray(acctRes.json?.result)) {
    accounts = acctRes.json.result.map((a) => ({ id: a.id, name: a.name }));
  } else {
    accountsError = formatCfError(acctRes);
  }

  let email = null;
  const userRes = await cfRequest('/user', token);
  if (userRes.ok && userRes.json?.result?.email) {
    email = userRes.json.result.email;
  }

  return {
    authenticated: true,
    status: verifyRes.json.result.status,
    accounts,
    accountsError,
    email,
  };
}

export async function listD1DatabasesApi(token, accountId) {
  const res = await cfRequest(`/accounts/${accountId}/d1/database?per_page=100`, token);
  if (!res.ok) {
    return { ok: false, error: formatCfError(res), databases: [] };
  }
  const databases = (res.json?.result ?? []).map((d) => ({
    uuid: d.uuid,
    id: d.uuid,
    name: d.name,
  }));
  return { ok: true, databases };
}

export async function createD1DatabaseApi(token, accountId, name) {
  const res = await cfRequest(`/accounts/${accountId}/d1/database`, token, {
    method: 'POST',
    body: { name },
  });
  if (!res.ok) {
    return { ok: false, error: formatCfError(res), database: null };
  }
  const d = res.json?.result;
  return {
    ok: true,
    database: d ? { uuid: d.uuid, id: d.uuid, name: d.name } : null,
  };
}

export async function listR2BucketsApi(token, accountId) {
  const res = await cfRequest(`/accounts/${accountId}/r2/buckets`, token);
  if (!res.ok) {
    return { ok: false, error: formatCfError(res), buckets: [] };
  }
  const buckets = (res.json?.result?.buckets ?? []).map((b) => b.name).filter(Boolean);
  return { ok: true, buckets };
}

export async function createR2BucketApi(token, accountId, name) {
  const res = await cfRequest(`/accounts/${accountId}/r2/buckets`, token, {
    method: 'POST',
    body: { name },
  });
  if (!res.ok) {
    return { ok: false, error: formatCfError(res) };
  }
  return { ok: true };
}
