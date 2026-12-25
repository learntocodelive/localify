/**
 * Platform / PWA static asset delivery (ensures Android/iOS browsers always check SW updates).
 */
export async function serveStaticAsset(request, env, pathname) {
  const assetRes = await env.ASSETS.fetch(request);
  if (pathname === '/sw.js') {
    const headers = new Headers(assetRes.headers);
    headers.set('cache-control', 'no-cache, must-revalidate');
    headers.set('service-worker-allowed', '/');
    return new Response(assetRes.body, {
      status: assetRes.status,
      statusText: assetRes.statusText,
      headers,
    });
  }
  return assetRes;
}
