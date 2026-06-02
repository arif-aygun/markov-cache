const CACHE_TTL_MS = 60_000;

function cacheStore() {
  if (!globalThis.__MARKOV_CACHE) globalThis.__MARKOV_CACHE = new Map();
  return globalThis.__MARKOV_CACHE;
}

function originStore() {
  if (!globalThis.__MARKOV_ORIGIN_DATA) globalThis.__MARKOV_ORIGIN_DATA = new Map();
  return globalThis.__MARKOV_ORIGIN_DATA;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function clampEndpoint(endpoint) {
  return String(endpoint || "unknown")
    .replace(/[^a-zA-Z0-9_/-]/g, "")
    .replace(/^\/+/, "")
    .slice(0, 64) || "unknown";
}

function hashString(value) {
  let hash = 0;
  for (const char of value) hash = (hash * 31 + char.charCodeAt(0)) % 100_000;
  return hash;
}

function stableScore(endpoint, index) {
  const hash = hashString(`${endpoint}:${index}`);
  return Math.round((hash / 100_000) * 1000) / 1000;
}

function cacheKey(run, endpoint) {
  return `${run || "default"}:${endpoint}`;
}

function readCache(run, endpoint) {
  const store = cacheStore();
  const key = cacheKey(run, endpoint);
  const entry = store.get(key);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > CACHE_TTL_MS) {
    store.delete(key);
    return null;
  }
  return entry;
}

function writeCache(run, endpoint, payload) {
  cacheStore().set(cacheKey(run, endpoint), {
    createdAt: Date.now(),
    payload
  });
}

function getOriginPayload(endpoint) {
  const store = originStore();
  if (!store.has(endpoint)) {
    store.set(endpoint, {
      id: `resource-${endpoint}`,
      endpoint,
      version: "v1",
      generatedAt: "2026-06-01T00:00:00.000Z",
      stable: true,
      note: "Stable benchmark payload. Repeated requests for this endpoint return the same data.",
      data: {
        title: `Benchmark backend payload for /${endpoint}`,
        records: Array.from({ length: 4 }, (_, index) => ({
          id: `${endpoint}-${index + 1}`,
          score: stableScore(endpoint, index + 1)
        }))
      }
    });
  }
  return store.get(endpoint);
}

function upstreamDelayMs(endpoint) {
  const base = 115 + (hashString(endpoint) % 95);
  return base + Math.round(Math.random() * 8);
}

function cacheDelayMs() {
  return 3 + Math.round(Math.random() * 3);
}

function json(body, status = 200) {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store"
    }
  });
}

export async function onRequest({ request }) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  if (request.method !== "GET") return json({ ok: false, error: "Method not allowed" }, 405);

  const url = new URL(request.url);
  const endpoint = clampEndpoint(url.searchParams.get("endpoint") || url.searchParams.get("endpointPath"));
  const strategy = String(url.searchParams.get("strategy") || "normal");
  const step = Number(url.searchParams.get("step") || 0);
  const run = String(url.searchParams.get("run") || "default");
  const startedAt = Date.now();

  let source = "upstream";
  let cache = "bypass";
  let payload;
  let delay;

  if (strategy === "normal") {
    delay = upstreamDelayMs(endpoint);
    await sleep(delay);
    payload = getOriginPayload(endpoint);
  } else if (strategy === "prefetch-warm") {
    delay = upstreamDelayMs(endpoint);
    await sleep(delay);
    payload = getOriginPayload(endpoint);
    writeCache(run, endpoint, payload);
    source = "upstream";
    cache = "warmed";
  } else if (strategy === "prefetch-miss") {
    delay = upstreamDelayMs(endpoint);
    await sleep(delay);
    payload = getOriginPayload(endpoint);
    source = "upstream";
    cache = "miss";
  } else {
    const cached = readCache(run, endpoint);
    if (cached) {
      delay = cacheDelayMs();
      await sleep(delay);
      payload = cached.payload;
      source = "memory-cache";
      cache = "hit";
    } else {
      delay = upstreamDelayMs(endpoint);
      await sleep(delay);
      payload = getOriginPayload(endpoint);
      source = "upstream";
      cache = "miss";
      if (strategy === "prefetch-hit" || strategy === "prefetch-cold-hit") writeCache(run, endpoint, payload);
    }
  }

  return json({
    ok: true,
    runtime: "cloudflare-pages-function",
    endpoint,
    strategy,
    run,
    step,
    source,
    cache,
    serverDelayMs: delay,
    elapsedMs: Date.now() - startedAt,
    payload
  });
}
