const fs = require("fs");
const path = require("path");
const config = require("./config");
const { handleXtreamRequest, sanitizeLogUrl } = require("./xtream");
const { hasM3uStreams, isValidM3u, getPlaylistCacheTtl } = require("./utils/helpers");

const DATA_DIR = path.join(__dirname, "data");
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR);

const memoryCache = new Map(); // filename -> { content, timestamp, ttlMs }
const inFlightRequests = new Map(); // filename -> Promise<string>
const BASE_CACHE_TTL_SEC = config.cacheTtl || 180;
const EMPTY_CACHE_TTL_MS = Math.min(BASE_CACHE_TTL_SEC * 1000, 60 * 1000);

/**
 * Get cached playlist or generate on-demand with thundering-herd protection
 */
async function getOrGeneratePlaylist(filename, generator, pathname = filename) {
  const now = Date.now();
  const targetTtlMs = getPlaylistCacheTtl(filename, BASE_CACHE_TTL_SEC) * 1000;
  const cached = memoryCache.get(filename);
  const cachedTtl = cached?.ttlMs || targetTtlMs;

  if (cached && (now - cached.timestamp < cachedTtl)) {
    return cached.content;
  }

  const cachePath = path.join(DATA_DIR, filename);

  // Check disk cache freshness on cold start or after restart
  if (!cached && fs.existsSync(cachePath)) {
    try {
      const stat = fs.statSync(cachePath);
      if (now - stat.mtimeMs < targetTtlMs) {
        const diskContent = await Bun.file(cachePath).text();
        memoryCache.set(filename, { content: diskContent, timestamp: stat.mtimeMs, ttlMs: targetTtlMs });
        return diskContent;
      }
    } catch (e) {}
  }

  // Avoid multiple simultaneous fetches for the same playlist (thundering herd protection)
  let fetchPromise = inFlightRequests.get(filename);
  if (!fetchPromise) {
    fetchPromise = (async () => {
      console.log(`[${new Date().toISOString()}] Generating playlist for ${pathname}...`);
      try {
        // Provide customConfig with cache accessor so composite generators like /all and /sports can reuse warm caches
        const generated = await generator({
          getCachedPlaylist: (subFilename, subGen) => getOrGeneratePlaylist(subFilename, subGen, subFilename),
        });

        if (hasM3uStreams(generated)) {
          memoryCache.set(filename, { content: generated, timestamp: Date.now(), ttlMs: targetTtlMs });
          Bun.write(cachePath, generated).catch(() => {});
          return generated;
        }
        if (isValidM3u(generated)) {
          memoryCache.set(filename, { content: generated, timestamp: Date.now(), ttlMs: EMPTY_CACHE_TTL_MS });
          return generated;
        }
      } catch (err) {
        console.warn(`[${new Date().toISOString()}] Generation failed for ${pathname}:`, err.message);
      }
      // If generation failed/invalid, fallback to stale cache if present
      if (cached?.content && hasM3uStreams(cached.content)) {
        console.warn(`[${new Date().toISOString()}] Generation failed for ${pathname}, using stale cache.`);
        return cached.content;
      }
      if (fs.existsSync(cachePath)) {
        try {
          const diskContent = await Bun.file(cachePath).text();
          if (hasM3uStreams(diskContent)) {
            console.warn(`[${new Date().toISOString()}] Using disk stale cache for ${pathname}.`);
            return diskContent;
          }
        } catch (e) {}
      }
      return "";
    })().finally(() => {
      inFlightRequests.delete(filename);
    });
    inFlightRequests.set(filename, fetchPromise);
  }

  return await fetchPromise;
}

const server = Bun.serve({
  port: config.port,
  async fetch(req) {
    const url = new URL(req.url);
    const ua = req.headers.get("user-agent") || "none";
    const timeStr = new Date().toISOString().substring(11, 19);
    console.log(`[HTTP ${timeStr}] ${req.method} ${sanitizeLogUrl(url)} | UA: ${ua}`);

    // Handle Xtream Codes API and streams only
    try {
      const xtreamRes = await handleXtreamRequest({
        req,
        url,
        config,
        getOrGeneratePlaylist,
      });
      if (xtreamRes) {
        return xtreamRes;
      }
    } catch (xtreamErr) {
      console.error("Xtream API error:", xtreamErr);
      return new Response("Xtream Internal Error", { status: 500 });
    }

    console.warn(`[HTTP:404 ${timeStr}] ⚠️ Unsupported / Non-Xtream route: ${req.method} ${sanitizeLogUrl(url)} | UA: "${ua}"`);
    return new Response("Not Found", { status: 404 });
  },
  idleTimeout: 30,
});

console.log(`IPTV Server is running at http://localhost:${server.port} (Xtream-only mode)`);
console.log(`--- Xtream Codes API ---`);
console.log(`- API URL:  http://localhost:${server.port}/player_api.php`);
console.log(`- XMLTV:    http://localhost:${server.port}/xmltv.php (auth required)`);
if (config.xtreamUsers) {
  console.log(`- Auth:     XTREAM_USERS strict mode enabled (direct provider logins disabled)`);
} else if (config.xtreamPassword) {
  console.log(`- Auth:     Provider username + XTREAM_PASSWORD`);
} else {
  console.warn(`- Auth:     ⚠️ Neither XTREAM_USERS nor XTREAM_PASSWORD is set; all logins will be rejected`);
}
