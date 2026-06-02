const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, "public");
const CACHE_TTL_MS = 60_000;

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

const prefetchCache = new Map();
const originDataStore = new Map();

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function clampEndpoint(endpoint) {
  return String(endpoint || "unknown")
    .replace(/[^a-zA-Z0-9_/-]/g, "")
    .replace(/^\/+/, "")
    .slice(0, 64) || "unknown";
}

function cacheKey(run, endpoint) {
  return `${run || "default"}:${endpoint}`;
}

function readCache(run, endpoint) {
  const key = cacheKey(run, endpoint);
  const entry = prefetchCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > CACHE_TTL_MS) {
    prefetchCache.delete(key);
    return null;
  }
  return entry;
}

function writeCache(run, endpoint, payload) {
  prefetchCache.set(cacheKey(run, endpoint), {
    createdAt: Date.now(),
    payload
  });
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

function getOriginPayload(endpoint) {
  if (!originDataStore.has(endpoint)) {
    originDataStore.set(endpoint, {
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
  return originDataStore.get(endpoint);
}

function makeProbePayload(endpoint) {
  return getOriginPayload(endpoint);
}

function upstreamDelayMs(endpoint) {
  const base = 115 + (hashString(endpoint) % 95);
  return base + Math.round(Math.random() * 8);
}

function cacheDelayMs() {
  return 3 + Math.round(Math.random() * 3);
}

async function probeApi(url, res) {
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
    payload = makeProbePayload(endpoint);
  } else if (strategy === "prefetch-warm") {
    delay = upstreamDelayMs(endpoint);
    await sleep(delay);
    payload = makeProbePayload(endpoint);
    writeCache(run, endpoint, payload);
    source = "upstream";
    cache = "warmed";
  } else if (strategy === "prefetch-miss") {
    delay = upstreamDelayMs(endpoint);
    await sleep(delay);
    payload = makeProbePayload(endpoint);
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
      payload = makeProbePayload(endpoint);
      source = "upstream";
      cache = "miss";
      if (strategy === "prefetch-hit" || strategy === "prefetch-cold-hit") {
        writeCache(run, endpoint, payload);
      }
    }
  }

  sendJson(res, 200, {
    ok: true,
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

function sendJson(res, statusCode, body) {
  const bytes = Buffer.from(JSON.stringify(body, null, 2));
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": bytes.length
  });
  res.end(bytes);
}

function serveStatic(req, res, url) {
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === "/") pathname = "/index.html";
  const requested = path.normalize(path.join(PUBLIC_DIR, pathname));

  const relative = path.relative(PUBLIC_DIR, requested);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    sendJson(res, 403, { ok: false, error: "Forbidden" });
    return;
  }

  fs.stat(requested, (statError, stat) => {
    if (statError || !stat.isFile()) {
      sendJson(res, 404, { ok: false, error: "Not found" });
      return;
    }

    const ext = path.extname(requested).toLowerCase();
    res.writeHead(200, {
      "content-type": mimeTypes[ext] || "application/octet-stream",
      "cache-control": ext === ".html" ? "no-store" : "public, max-age=3600"
    });
    fs.createReadStream(requested).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/api/health") {
    sendJson(res, 200, {
      ok: true,
      cacheEntries: prefetchCache.size,
      cacheTtlMs: CACHE_TTL_MS
    });
    return;
  }

  if (url.pathname === "/api/probe") {
    probeApi(url, res).catch(error => {
      sendJson(res, 500, {
        ok: false,
        error: error.message
      });
    });
    return;
  }

  serveStatic(req, res, url);
});

server.listen(PORT, () => {
  console.log(`Markov Cache server running at http://localhost:${PORT}`);
});
