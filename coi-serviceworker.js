const CACHE_NAME = "pvzrh-shards-v3";
// Shards are kept on disk (Cache Storage) and served as Blob slices, which the browser reads from disk.
// The old version kept every shard as an ArrayBuffer in this worker forever (~450 MB of RAM, plus a copy
// per range request); only small Blob handles are remembered now.
const blobCache = new Map();
const BLOB_HANDLES_MAX = 64;
const inflight = new Map();

function remember(cleanUrl, blob) {
  blobCache.delete(cleanUrl);
  blobCache.set(cleanUrl, blob);
  while (blobCache.size > BLOB_HANDLES_MAX) blobCache.delete(blobCache.keys().next().value);
}

async function getShardBlob(cleanUrl) {
  const hit = blobCache.get(cleanUrl);
  if (hit) {
    remember(cleanUrl, hit);
    return hit;
  }
  if (inflight.has(cleanUrl)) return inflight.get(cleanUrl);

  const task = (async () => {
    try {
      let cache = null;
      try {
        cache = await caches.open(CACHE_NAME);
        const cached = await cache.match(cleanUrl);
        if (cached) {
          const blob = await cached.blob();
          if (blob.size > 0) {
            remember(cleanUrl, blob);
            return blob;
          }
          await cache.delete(cleanUrl);
        }
      } catch (e) {
        cache = null;
      }

      // Fetch full shard with no Range header so GitHub Pages CDN returns the complete binary
      const res = await fetch(cleanUrl + "?v=3", { method: "GET", cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${cleanUrl}`);

      let blob = null;
      if (cache) {
        try {
          // streamed straight to disk, never held whole in memory
          await cache.put(
            cleanUrl,
            new Response(res.body, { status: 200, headers: { "Content-Type": "application/octet-stream" } })
          );
          const stored = await cache.match(cleanUrl);
          blob = stored ? await stored.blob() : null;
        } catch (e) {
          // out of storage quota: serve this request from memory once, without keeping it
          blob = null;
          if (res.bodyUsed) return getShardBlobUncached(cleanUrl);
        }
      }
      if (!blob) blob = await res.blob();
      if (blob.size === 0) {
        if (cache) await cache.delete(cleanUrl).catch(() => {});
        throw new Error(`Empty 0-byte shard for ${cleanUrl}`);
      }
      if (cache) remember(cleanUrl, blob);
      return blob;
    } finally {
      inflight.delete(cleanUrl);
    }
  })();

  inflight.set(cleanUrl, task);
  return task;
}

async function getShardBlobUncached(cleanUrl) {
  const res = await fetch(cleanUrl + "?v=3", { method: "GET", cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${cleanUrl}`);
  const blob = await res.blob();
  if (blob.size === 0) throw new Error(`Empty 0-byte shard for ${cleanUrl}`);
  return blob;
}

function buildRangeResponse(fullBuf, rangeHeader) {
  const total = fullBuf.size;
  const headers = {
    "Content-Type": "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Opener-Policy": "same-origin"
  };

  if (!rangeHeader) {
    return new Response(fullBuf, {
      status: 200,
      statusText: "OK",
      headers: { ...headers, "Content-Length": String(total) }
    });
  }

  const m = String(rangeHeader).match(/bytes=(\d+)-(\d*)/i);
  if (!m) {
    return new Response(fullBuf, {
      status: 200,
      statusText: "OK",
      headers: { ...headers, "Content-Length": String(total) }
    });
  }

  const start = Math.min(parseInt(m[1], 10), total);
  const end = m[2] !== "" ? Math.min(parseInt(m[2], 10), Math.max(0, total - 1)) : Math.max(0, total - 1);
  const slice = end >= start ? fullBuf.slice(start, end + 1) : new Blob([]);

  return new Response(slice, {
    status: 206,
    statusText: "Partial Content",
    headers: {
      ...headers,
      "Content-Length": String(slice.size),
      "Content-Range": `bytes ${start}-${end}/${total}`
    }
  });
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.cache === "only-if-cached" && req.mode !== "same-origin") return;

  const url = new URL(req.url);

  // Intercept every data/* shard read from both main thread and Loading.AsyncRead Web Workers
  if (/\/data\/[^/]+$/i.test(url.pathname)) {
    const cleanUrl = url.origin + url.pathname;
    const rangeHeader = req.headers.get("range");
    event.respondWith(
      getShardBlob(cleanUrl).then((fullBuf) => buildRangeResponse(fullBuf, rangeHeader))
    );
    return;
  }

  event.respondWith(
    fetch(req).then((response) => {
      if (response.status === 0) return response;
      const newHeaders = new Headers(response.headers);
      newHeaders.set("Cross-Origin-Embedder-Policy", "require-corp");
      newHeaders.set("Cross-Origin-Opener-Policy", "same-origin");
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: newHeaders
      });
    })
  );
});
