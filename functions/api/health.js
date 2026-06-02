export function onRequest() {
  const cache = globalThis.__MARKOV_CACHE;
  return Response.json({
    ok: true,
    runtime: "cloudflare-pages-function",
    cacheEntries: cache instanceof Map ? cache.size : 0,
    cacheTtlMs: 60_000
  }, {
    headers: {
      "cache-control": "no-store"
    }
  });
}
