import crypto from 'node:crypto';

const SHA256_EMPTY = crypto.createHash('sha256').update('').digest('hex');

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function rfc3986Encode(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeS3Path(pathname) {
  return pathname
    .split('/')
    .map((segment) => rfc3986Encode(segment))
    .join('/');
}

/**
 * Normalizes a Backblaze B2 S3-compatible endpoint and extracts its region.
 * Example: "https://s3.us-west-004.backblazeb2.com/" -> { endpoint: "s3.us-west-004.backblazeb2.com", region: "us-west-004" }
 */
export function normalizeB2Endpoint(input) {
  let host = input.trim().toLowerCase();
  host = host.replace(/^https?:\/\//, '');
  host = host.replace(/\/.*$/, '');
  const match = host.match(/^s3\.([a-z0-9-]+)\.backblazeb2\.com$/);
  if (!match) {
    return null;
  }
  return { endpoint: host, region: match[1] };
}

function getSignatureKey(secretKey, dateStamp, region, service = 's3') {
  const kDate = hmac(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

/**
 * Minimal AWS SigV4 signed request against an S3-compatible endpoint (path-style).
 */
export async function signedS3Request({
  method,
  endpoint,
  region,
  bucket,
  key,
  accessKeyId,
  secretAccessKey,
  body,
  headers = {},
  timeoutMs = 15000,
}) {
  const cleanKey = key.replace(/^\/+/, '');
  const canonicalUri = encodeS3Path(`/${bucket}/${cleanKey}`);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const payloadBuf = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(body);
  const payloadHash = payloadBuf ? sha256Hex(payloadBuf) : SHA256_EMPTY;

  const reqHeaders = new Map();
  reqHeaders.set('host', endpoint);
  reqHeaders.set('x-amz-date', amzDate);
  reqHeaders.set('x-amz-content-sha256', payloadHash);
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && v !== null) {
      reqHeaders.set(k.toLowerCase(), String(v).trim());
    }
  }

  const sortedHeaderKeys = [...reqHeaders.keys()].sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${reqHeaders.get(k)}\n`).join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = getSignatureKey(secretAccessKey, dateStamp, region, 's3');
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  const fetchHeaders = {};
  for (const [k, v] of reqHeaders.entries()) {
    if (k !== 'host') fetchHeaders[k] = v;
  }
  fetchHeaders.authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const url = `https://${endpoint}${canonicalUri}`;
  return fetch(url, {
    method: method.toUpperCase(),
    headers: fetchHeaders,
    body: payloadBuf ?? undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/**
 * End-to-end live probe for a Backblaze B2 private bucket using only object R/W/D permissions.
 * Tests: PUT -> unauthenticated GET (privacy) -> Range GET (206) -> DELETE cleanup.
 */
export async function testB2Bucket({ endpoint, region, bucket, keyId, applicationKey }) {
  const probeKey = `.localify-probe/${crypto.randomBytes(8).toString('hex')}.bin`;
  const probePayload = Buffer.from('LOCALIFY-B2-RANGE-PROBE-0123456789');
  const results = {
    putOk: false,
    privateConfirmed: false,
    rangeOk: false,
    deleteOk: false,
    errors: [],
  };

  // 1. PUT probe object
  const putRes = await signedS3Request({
    method: 'PUT',
    endpoint,
    region,
    bucket,
    key: probeKey,
    accessKeyId: keyId,
    secretAccessKey: applicationKey,
    body: probePayload,
    headers: { 'content-type': 'application/octet-stream' },
  });

  if (!putRes.ok) {
    const detail = (await putRes.text().catch(() => '')).slice(0, 300);
    results.errors.push(`PUT failed (HTTP ${putRes.status}): ${detail || putRes.statusText}`);
    return results;
  }
  results.putOk = true;

  try {
    // 2. Unauthenticated GET must NOT succeed (confirms bucket is private)
    const publicUrl = `https://${endpoint}/${encodeS3Path(`${bucket}/${probeKey}`)}`;
    const anonRes = await fetch(publicUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(10000),
    });
    if (anonRes.status === 401 || anonRes.status === 403 || anonRes.status === 404) {
      results.privateConfirmed = true;
    } else {
      results.errors.push(
        `Bucket appears PUBLIC (unauthenticated GET returned HTTP ${anonRes.status}). Set bucket visibility to Private.`,
      );
    }

    // 3. Authenticated byte-range GET must return 206 with exact bytes
    const rangeRes = await signedS3Request({
      method: 'GET',
      endpoint,
      region,
      bucket,
      key: probeKey,
      accessKeyId: keyId,
      secretAccessKey: applicationKey,
      headers: { range: 'bytes=0-7' },
    });
    const slice = Buffer.from(await rangeRes.arrayBuffer());
    const expectedSlice = probePayload.subarray(0, 8);
    if (rangeRes.status === 206 && slice.equals(expectedSlice)) {
      results.rangeOk = true;
    } else {
      results.errors.push(
        `Range GET failed (expected 206 & "${expectedSlice.toString()}", got HTTP ${rangeRes.status} & "${slice.toString()}")`,
      );
    }
  } finally {
    // 4. Always try to clean up probe object
    const delRes = await signedS3Request({
      method: 'DELETE',
      endpoint,
      region,
      bucket,
      key: probeKey,
      accessKeyId: keyId,
      secretAccessKey: applicationKey,
    }).catch((err) => ({ ok: false, status: 0, statusText: err.message }));

    if (delRes.ok || delRes.status === 204) {
      results.deleteOk = true;
    } else {
      results.errors.push(
        `Probe cleanup DELETE failed (HTTP ${delRes.status}: ${delRes.statusText}). Remove "${probeKey}" manually if needed.`,
      );
    }
  }

  return results;
}

/**
 * Checks Backblaze native API key metadata (bucket scoping, capabilities)
 * and optionally inspects or sets the hidden-version cleanup lifecycle rule
 * (daysFromHidingToDeleting: 1) so deleted songs don't eat into the 10 GB free cap.
 */
export async function inspectAndConfigureB2Lifecycle({ keyId, applicationKey, bucket }) {
  const authHeader = `Basic ${Buffer.from(`${keyId}:${applicationKey}`).toString('base64')}`;
  const authRes = await fetch('https://api.backblazeb2.com/b2api/v3/b2_authorize_account', {
    method: 'GET',
    headers: { authorization: authHeader },
    signal: AbortSignal.timeout(10000),
  });

  if (!authRes.ok) {
    return { ok: false, reason: `b2_authorize_account HTTP ${authRes.status}` };
  }

  const auth = await authRes.json();
  const capabilities = auth?.apiInfo?.storageApi?.capabilities ?? [];
  const restrictedBucket = auth?.apiInfo?.storageApi?.bucketName ?? null;
  const apiUrl = auth?.apiInfo?.storageApi?.apiUrl;
  const accountId = auth?.accountId;
  const authToken = auth?.authorizationToken;

  const summary = {
    ok: true,
    capabilities,
    restrictedToBucket: restrictedBucket,
    isBucketScoped: Boolean(restrictedBucket),
    lifecycleStatus: 'unknown',
    lifecycleConfigured: false,
  };

  if (!capabilities.includes('listBuckets') || !apiUrl || !accountId || !authToken) {
    summary.lifecycleStatus = 'key-cannot-manage-lifecycle';
    return summary;
  }

  const listRes = await fetch(`${apiUrl}/b2api/v3/b2_list_buckets`, {
    method: 'POST',
    headers: {
      authorization: authToken,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ accountId, bucketName: bucket }),
    signal: AbortSignal.timeout(10000),
  });

  if (!listRes.ok) {
    summary.lifecycleStatus = 'list-buckets-failed';
    return summary;
  }

  const listData = await listRes.json();
  const target = (listData.buckets ?? []).find((b) => b.bucketName === bucket);
  if (!target) {
    summary.lifecycleStatus = 'bucket-not-found';
    return summary;
  }

  summary.bucketType = target.bucketType;
  const existingRules = Array.isArray(target.lifecycleRules) ? target.lifecycleRules : [];
  const hasCleanupRule = existingRules.some(
    (r) => r.fileNamePrefix === '' && typeof r.daysFromHidingToDeleting === 'number' && r.daysFromHidingToDeleting <= 7,
  );

  if (hasCleanupRule) {
    summary.lifecycleStatus = 'already-configured';
    summary.lifecycleConfigured = true;
    return summary;
  }

  if (!capabilities.includes('writeBuckets')) {
    summary.lifecycleStatus = 'needs-manual-rule';
    return summary;
  }

  const nextRules = [
    ...existingRules.filter((r) => r.fileNamePrefix !== ''),
    {
      daysFromHidingToDeleting: 1,
      daysFromUploadingToHiding: null,
      fileNamePrefix: '',
    },
  ];

  const updateRes = await fetch(`${apiUrl}/b2api/v3/b2_update_bucket`, {
    method: 'POST',
    headers: {
      authorization: authToken,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      accountId,
      bucketId: target.bucketId,
      lifecycleRules: nextRules,
    }),
    signal: AbortSignal.timeout(10000),
  });

  if (updateRes.ok) {
    summary.lifecycleStatus = 'configured-now';
    summary.lifecycleConfigured = true;
  } else {
    summary.lifecycleStatus = 'update-failed';
  }

  return summary;
}
