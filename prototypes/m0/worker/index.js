/**
 * Localify Milestone 0 Cloudflare Worker (Static Assets + B2/R2 Range Proxy + Upload Checksum Benchmark).
 *
 * Uses Web Crypto only (zero Node.js dependencies) so it runs cleanly under Cloudflare Workers Free
 * (10 ms CPU limit per request). Supports both:
 *  - Profile B: Backblaze B2 (AWS SigV4 signed requests via B2_KEY_ID / B2_APPLICATION_KEY)
 *  - Profile A: Cloudflare R2 (native env.AUDIO_BUCKET binding, when configured)
 *
 * Env vars / secrets:
 *  - STORAGE_PROFILE: "b2" | "r2"
 *  - B2_BUCKET, B2_ENDPOINT, B2_REGION (non-secret vars)
 *  - B2_KEY_ID, B2_APPLICATION_KEY (secrets)
 *  - OWNER_KEY_HASH (hex SHA-256 of OWNER_RECOVERY_KEY, guards /api/v0/bench/upload)
 *  - AUDIO_BUCKET (optional R2 binding for Profile A)
 */

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MiB hard v1 track cap
const BENCH_PREFIX = '.localify-m0-bench/';
const SHA256_EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const enc = new TextEncoder();

function toHex(buf) {
  const bytes = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

async function digestHex(algo, data) {
  const input = typeof data === 'string' ? enc.encode(data) : data;
  return toHex(await crypto.subtle.digest(algo, input));
}

async function hmacRaw(key, data) {
  const rawKey = typeof key === 'string' ? enc.encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    rawKey,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return crypto.subtle.sign('HMAC', cryptoKey, typeof data === 'string' ? enc.encode(data) : data);
}

function constantTimeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function rfc3986Encode(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeS3Path(pathname) {
  return pathname.split('/').map(rfc3986Encode).join('/');
}

async function signedB2Fetch({
  method,
  endpoint,
  region,
  bucket,
  key,
  keyId,
  applicationKey,
  body,
  payloadSha256 = SHA256_EMPTY,
  headers = {},
}) {
  const cleanKey = key.replace(/^\/+/, '');
  const canonicalUri = encodeS3Path(`/${bucket}/${cleanKey}`);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const reqHeaders = new Map();
  reqHeaders.set('host', endpoint);
  reqHeaders.set('x-amz-date', amzDate);
  reqHeaders.set('x-amz-content-sha256', payloadSha256);
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && v !== null && v !== '') {
      reqHeaders.set(k.toLowerCase(), String(v).trim());
    }
  }

  const sortedKeys = [...reqHeaders.keys()].sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${reqHeaders.get(k)}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadSha256,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    await digestHex('SHA-256', canonicalRequest),
  ].join('\n');

  const kDate = await hmacRaw(`AWS4${applicationKey}`, dateStamp);
  const kRegion = await hmacRaw(kDate, region);
  const kService = await hmacRaw(kRegion, 's3');
  const kSigning = await hmacRaw(kService, 'aws4_request');
  const signature = toHex(await hmacRaw(kSigning, stringToSign));

  const fetchHeaders = {};
  for (const [k, v] of reqHeaders.entries()) {
    if (k !== 'host') fetchHeaders[k] = v;
  }
  fetchHeaders.authorization =
    `AWS4-HMAC-SHA256 Credential=${keyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return fetch(`https://${endpoint}${canonicalUri}`, {
    method: method.toUpperCase(),
    headers: fetchHeaders,
    body,
  });
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'private, no-store',
    },
  });
}

async function authorizeBench(request, env) {
  if (!env.OWNER_KEY_HASH) return false;
  const auth = request.headers.get('authorization') || '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const tokenHash = await digestHex('SHA-256', match[1].trim());
  return constantTimeEqualHex(tokenHash, env.OWNER_KEY_HASH.toLowerCase());
}

async function handleMediaProxy(request, env, mediaId) {
  const safeId = mediaId.replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safeId) return jsonResponse({ error: 'INVALID_MEDIA_ID' }, 400);

  const objectKey = `m0/${safeId}.m4a`;
  const rangeHeader = request.headers.get('range');
  const method = request.method.toUpperCase();

  // 1. Profile A: R2 binding if present
  if (env.AUDIO_BUCKET) {
    const obj = await env.AUDIO_BUCKET.get(objectKey, rangeHeader ? { range: request.headers } : undefined);
    if (!obj) return jsonResponse({ error: 'NOT_FOUND' }, 404);
    const headers = new Headers({
      'accept-ranges': 'bytes',
      'content-type': obj.httpMetadata?.contentType || 'audio/mp4',
      'cache-control': 'private, no-store',
    });
    if (obj.range && 'offset' in obj.range) {
      const start = obj.range.offset ?? 0;
      const len = obj.range.length ?? obj.size - start;
      const end = start + len - 1;
      headers.set('content-range', `bytes ${start}-${end}/${obj.size}`);
      headers.set('content-length', String(len));
      return new Response(method === 'HEAD' ? null : obj.body, { status: 206, headers });
    }
    headers.set('content-length', String(obj.size));
    return new Response(method === 'HEAD' ? null : obj.body, { status: 200, headers });
  }

  // 2. Profile B: Backblaze B2 (SigV4 Range passthrough)
  if (env.B2_BUCKET && env.B2_ENDPOINT && env.B2_REGION && env.B2_KEY_ID && env.B2_APPLICATION_KEY) {
    const upstream = await signedB2Fetch({
      method,
      endpoint: env.B2_ENDPOINT,
      region: env.B2_REGION,
      bucket: env.B2_BUCKET,
      key: objectKey,
      keyId: env.B2_KEY_ID,
      applicationKey: env.B2_APPLICATION_KEY,
      headers: rangeHeader ? { range: rangeHeader } : {},
    });

    if (upstream.status === 404) {
      return jsonResponse({ error: 'NOT_FOUND' }, 404);
    }

    const headers = new Headers({
      'accept-ranges': 'bytes',
      'content-type': upstream.headers.get('content-type') || 'audio/mp4',
      'cache-control': 'private, no-store',
    });
    for (const h of ['content-range', 'content-length', 'etag']) {
      const val = upstream.headers.get(h);
      if (val) headers.set(h, val);
    }
    return new Response(method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      headers,
    });
  }

  // 3. Fallback: serve generated fixture directly from Static Assets if B2/R2 object not uploaded yet
  if (env.ASSETS) {
    const assetUrl = new URL(`/fixtures/${safeId}.m4a`, request.url);
    return env.ASSETS.fetch(new Request(assetUrl, { method, headers: request.headers }));
  }

  return jsonResponse({ error: 'STORAGE_NOT_CONFIGURED' }, 503);
}

/**
 * Single-shot upload & checksum benchmark endpoint (protected by OWNER_RECOVERY_KEY).
 * Tests Worker CPU/wall-time feasibility for SHA-256, SHA-1, or UNSIGNED-PAYLOAD upload up to 25 MiB.
 * Always writes under `.localify-m0-bench/` and immediately deletes the probe object.
 */
async function handleBenchUpload(request, env) {
  if (!(await authorizeBench(request, env))) {
    return jsonResponse({ error: 'UNAUTHORIZED' }, 401);
  }

  const url = new URL(request.url);
  const mode = url.searchParams.get('mode') || 'sha256'; // sha256 | sha1 | unsigned
  const expectedSha256 = (request.headers.get('x-expected-sha256') || '').toLowerCase() || null;
  const contentLength = Number.parseInt(request.headers.get('content-length') || '0', 10);
  if (contentLength > MAX_UPLOAD_BYTES) {
    return jsonResponse({ error: 'PAYLOAD_TOO_LARGE', maxBytes: MAX_UPLOAD_BYTES }, 413);
  }

  const tStart = performance.now();
  const payload = await request.arrayBuffer();
  const tRead = performance.now();

  if (payload.byteLength > MAX_UPLOAD_BYTES) {
    return jsonResponse({ error: 'PAYLOAD_TOO_LARGE', maxBytes: MAX_UPLOAD_BYTES }, 413);
  }

  let payloadSha256Header = 'UNSIGNED-PAYLOAD';
  let hashHex = null;
  let hashMatch = null;
  let hashAlgo = null;

  if (mode === 'sha256') {
    hashAlgo = 'SHA-256';
    hashHex = await digestHex('SHA-256', payload);
    payloadSha256Header = hashHex;
    if (expectedSha256) hashMatch = constantTimeEqualHex(hashHex, expectedSha256);
  } else if (mode === 'sha1') {
    hashAlgo = 'SHA-1';
    hashHex = await digestHex('SHA-1', payload);
  }
  const tHash = performance.now();

  const probeKey = `${BENCH_PREFIX}${crypto.randomUUID()}.bin`;
  let uploadStatus = 0;
  let deleteStatus = 0;
  let storageBackend = 'none';

  if (env.AUDIO_BUCKET) {
    storageBackend = 'r2';
    const opts = { httpMetadata: { contentType: 'application/octet-stream' } };
    if (mode === 'sha256' && hashHex) opts.sha256 = hashHex;
    await env.AUDIO_BUCKET.put(probeKey, payload, opts);
    uploadStatus = 200;
    const tUp = performance.now();
    await env.AUDIO_BUCKET.delete(probeKey);
    deleteStatus = 204;
    const tDel = performance.now();
    return jsonResponse({
      ok: true,
      storageBackend,
      mode,
      hashAlgo,
      hashHex,
      hashMatch,
      bytes: payload.byteLength,
      uploadStatus,
      deleteStatus,
      timingsMs: {
        read: Number((tRead - tStart).toFixed(2)),
        hash: Number((tHash - tRead).toFixed(2)),
        upload: Number((tUp - tHash).toFixed(2)),
        delete: Number((tDel - tUp).toFixed(2)),
        total: Number((tDel - tStart).toFixed(2)),
      },
    });
  }

  if (env.B2_BUCKET && env.B2_ENDPOINT && env.B2_REGION && env.B2_KEY_ID && env.B2_APPLICATION_KEY) {
    storageBackend = 'b2';
    const putRes = await signedB2Fetch({
      method: 'PUT',
      endpoint: env.B2_ENDPOINT,
      region: env.B2_REGION,
      bucket: env.B2_BUCKET,
      key: probeKey,
      keyId: env.B2_KEY_ID,
      applicationKey: env.B2_APPLICATION_KEY,
      body: payload,
      payloadSha256: payloadSha256Header,
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(payload.byteLength),
      },
    });
    uploadStatus = putRes.status;
    const putBody = putRes.ok ? '' : (await putRes.text().catch(() => '')).slice(0, 300);
    const tUp = performance.now();

    const delRes = await signedB2Fetch({
      method: 'DELETE',
      endpoint: env.B2_ENDPOINT,
      region: env.B2_REGION,
      bucket: env.B2_BUCKET,
      key: probeKey,
      keyId: env.B2_KEY_ID,
      applicationKey: env.B2_APPLICATION_KEY,
    });
    deleteStatus = delRes.status;
    const tDel = performance.now();

    return jsonResponse({
      ok: putRes.ok && (delRes.ok || delRes.status === 204),
      storageBackend,
      mode,
      hashAlgo,
      hashHex,
      hashMatch,
      bytes: payload.byteLength,
      uploadStatus,
      deleteStatus,
      error: putBody || undefined,
      timingsMs: {
        read: Number((tRead - tStart).toFixed(2)),
        hash: Number((tHash - tRead).toFixed(2)),
        upload: Number((tUp - tHash).toFixed(2)),
        delete: Number((tDel - tUp).toFixed(2)),
        total: Number((tDel - tStart).toFixed(2)),
      },
    }, putRes.ok ? 200 : 502);
  }

  return jsonResponse({ error: 'STORAGE_NOT_CONFIGURED' }, 503);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (pathname === '/api/v0/health') {
      return jsonResponse({
        ok: true,
        storageProfile: env.AUDIO_BUCKET ? 'r2' : env.B2_BUCKET ? 'b2' : 'assets-only',
        bucket: env.B2_BUCKET || null,
        endpoint: env.B2_ENDPOINT || null,
        region: env.B2_REGION || null,
        hasR2Binding: Boolean(env.AUDIO_BUCKET),
        hasB2Creds: Boolean(env.B2_KEY_ID && env.B2_APPLICATION_KEY),
        hasBenchAuth: Boolean(env.OWNER_KEY_HASH),
      });
    }

    const mediaMatch = pathname.match(/^\/api\/v0\/media\/([a-zA-Z0-9._-]+)$/);
    if (mediaMatch && (request.method === 'GET' || request.method === 'HEAD')) {
      return handleMediaProxy(request, env, mediaMatch[1]);
    }

    if (pathname === '/api/v0/bench/upload' && request.method === 'PUT') {
      return handleBenchUpload(request, env);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not Found', { status: 404 });
  },
};
