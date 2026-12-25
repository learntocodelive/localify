/**
 * @localify/storage
 * Unified private object storage adapter supporting:
 *  - Profile A: Cloudflare R2 (`env.AUDIO_BUCKET` binding)
 *  - Profile B: Backblaze B2 (`env.B2_BUCKET`, `env.B2_ENDPOINT`, `env.B2_REGION`,
 *               `env.B2_KEY_ID`, `env.B2_APPLICATION_KEY` via Web Crypto AWS SigV4)
 *
 * Pure Web Crypto — zero Node.js dependencies.
 */
import { parseRangeHeader } from '../contracts/index.js';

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

async function sha256Hex(data) {
  const input = typeof data === 'string' ? enc.encode(data) : data;
  return toHex(await crypto.subtle.digest('SHA-256', input));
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

function rfc3986Encode(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeS3Path(pathname) {
  return pathname.split('/').map(rfc3986Encode).join('/');
}

export function mediaObjectKey(mediaId, ext = 'm4a') {
  const cleanExt = String(ext || 'm4a').toLowerCase().replace(/[^a-z0-9]/g, '') || 'm4a';
  return `media/${mediaId}.${cleanExt}`;
}

export function artworkObjectKey(artworkId) {
  return `artwork/${artworkId}.webp`;
}

export function stagingObjectKey(uploadId) {
  return `staging/${uploadId}.m4a`;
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
    await sha256Hex(canonicalRequest),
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

function createR2Adapter(bucket) {
  return {
    profile: 'r2',
    configured: true,
    bucketName: 'R2_BINDING',

    async get(key, { rangeHeader = null, head = false } = {}) {
      if (head) {
        const meta = await bucket.head(key);
        if (!meta) return { status: 404, headers: new Headers(), body: null, bytesServed: 0 };
        const parsed = parseRangeHeader(rangeHeader, meta.size);
        if (parsed.kind === 'unsatisfiable') {
          return {
            status: 416,
            headers: new Headers({
              'accept-ranges': 'bytes',
              'content-range': `bytes */${meta.size}`,
            }),
            body: null,
            bytesServed: 0,
          };
        }
        const headers = new Headers({
          'accept-ranges': 'bytes',
          'content-type': meta.httpMetadata?.contentType || 'application/octet-stream',
          etag: meta.httpEtag || '',
        });
        if (parsed.kind === 'partial') {
          headers.set('content-range', `bytes ${parsed.start}-${parsed.end}/${meta.size}`);
          headers.set('content-length', String(parsed.end - parsed.start + 1));
          return { status: 206, headers, body: null, bytesServed: 0 };
        }
        headers.set('content-length', String(meta.size));
        return { status: 200, headers, body: null, bytesServed: 0 };
      }

      const obj = await bucket.get(
        key,
        rangeHeader ? { range: new Headers({ range: rangeHeader }) } : undefined,
      );
      if (!obj) return { status: 404, headers: new Headers(), body: null, bytesServed: 0 };

      const headers = new Headers({
        'accept-ranges': 'bytes',
        'content-type': obj.httpMetadata?.contentType || 'application/octet-stream',
      });
      if (obj.httpEtag) headers.set('etag', obj.httpEtag);

      if (obj.range && 'offset' in obj.range) {
        const start = obj.range.offset ?? 0;
        const len = obj.range.length ?? obj.size - start;
        const end = start + len - 1;
        headers.set('content-range', `bytes ${start}-${end}/${obj.size}`);
        headers.set('content-length', String(len));
        return { status: 206, headers, body: obj.body, bytesServed: len };
      }
      headers.set('content-length', String(obj.size));
      return { status: 200, headers, body: obj.body, bytesServed: obj.size };
    },

    async put(key, body, { contentType = 'application/octet-stream', sha256 = undefined } = {}) {
      const opts = { httpMetadata: { contentType } };
      if (sha256) opts.sha256 = sha256;
      const obj = await bucket.put(key, body, opts);
      return { ok: true, status: 200, providerVersion: obj?.version || null, etag: obj?.httpEtag || null };
    },

    async delete(key) {
      await bucket.delete(key);
      return { ok: true, status: 204 };
    },
  };
}

function createB2Adapter(env) {
  const { B2_BUCKET: bucket, B2_ENDPOINT: endpoint, B2_REGION: region, B2_KEY_ID: keyId, B2_APPLICATION_KEY: applicationKey } = env;
  return {
    profile: 'b2',
    configured: true,
    bucketName: bucket,
    endpoint,
    region,

    async get(key, { rangeHeader = null, head = false } = {}) {
      const upstream = await signedB2Fetch({
        method: head ? 'HEAD' : 'GET',
        endpoint,
        region,
        bucket,
        key,
        keyId,
        applicationKey,
        headers: rangeHeader ? { range: rangeHeader } : {},
      });
      const headers = new Headers({
        'accept-ranges': 'bytes',
        'content-type': upstream.headers.get('content-type') || 'application/octet-stream',
      });
      for (const h of ['content-range', 'content-length', 'etag', 'x-bz-file-id']) {
        const val = upstream.headers.get(h);
        if (val) headers.set(h, val);
      }
      const lenHeader = Number.parseInt(upstream.headers.get('content-length') || '0', 10);
      return {
        status: upstream.status,
        headers,
        body: head ? null : upstream.body,
        bytesServed: head || !Number.isFinite(lenHeader) ? 0 : lenHeader,
      };
    },

    async put(key, body, { contentType = 'application/octet-stream', sha256 = undefined, contentLength = undefined } = {}) {
      const payloadSha = sha256 || 'UNSIGNED-PAYLOAD';
      const headers = { 'content-type': contentType };
      if (contentLength !== undefined) {
        headers['content-length'] = String(contentLength);
      } else if (body instanceof ArrayBuffer) {
        headers['content-length'] = String(body.byteLength);
      } else if (ArrayBuffer.isView(body)) {
        headers['content-length'] = String(body.byteLength);
      }
      const res = await signedB2Fetch({
        method: 'PUT',
        endpoint,
        region,
        bucket,
        key,
        keyId,
        applicationKey,
        body,
        payloadSha256: payloadSha,
        headers,
      });
      return {
        ok: res.ok,
        status: res.status,
        providerVersion: res.headers.get('x-amz-version-id') || null,
        etag: res.headers.get('etag') || null,
      };
    },

    async delete(key) {
      const res = await signedB2Fetch({
        method: 'DELETE',
        endpoint,
        region,
        bucket,
        key,
        keyId,
        applicationKey,
      });
      return { ok: res.ok || res.status === 204 || res.status === 404, status: res.status };
    },
  };
}

/**
 * Returns the configured storage adapter (R2 binding takes precedence over B2 env vars).
 */
export function createStorageAdapter(env) {
  if (env?.AUDIO_BUCKET) {
    return createR2Adapter(env.AUDIO_BUCKET);
  }
  if (env?.B2_BUCKET && env?.B2_ENDPOINT && env?.B2_REGION && env?.B2_KEY_ID && env?.B2_APPLICATION_KEY) {
    return createB2Adapter(env);
  }
  return {
    profile: 'none',
    configured: false,
    bucketName: null,
  };
}
