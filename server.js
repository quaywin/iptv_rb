const fs = require("fs");
const path = require("path");
const config = require("./config");
const { getRouteHandler } = require("./routes");
const { handleXtreamRequest } = require("./xtream");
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
    console.log(`[HTTP ${timeStr}] ${req.method} ${url.pathname}${url.search} | UA: ${ua}`);

    // 1. Handle Xtream Codes API and streams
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

    // 2. Handle standard M3U playlist routes
    const route = getRouteHandler(url.pathname);

    if (!route) {
      console.warn(`[HTTP:404 ${timeStr}] ⚠️ Unsupported / Unhandled route: ${req.method} ${url.pathname}${url.search} | UA: "${ua}"`);
      return new Response("Not Found", { status: 404 });
    }

    try {
      const content = await getOrGeneratePlaylist(route.filename, route.generator, url.pathname);

      if (!content?.trim()) {
        return new Response("No playlist available", { status: 404 });
      }

      const routeTtl = getPlaylistCacheTtl(route.filename, BASE_CACHE_TTL_SEC);
      const maxAge = hasM3uStreams(content) ? routeTtl : Math.min(routeTtl, 60);

      return new Response(content, {
        headers: {
          "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
          "Content-Disposition": `attachment; filename="${route.filename}"`,
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": `public, max-age=${maxAge}`,
          "Cloudflare-CDN-Cache-Control": `max-age=${maxAge}`
        }
      });
    } catch (error) {
      console.error("Playlist error:", error);
      return new Response("Error generating playlist", { status: 500 });
    }
  },
  idleTimeout: 30,
});

console.log(`IPTV Server is running at http://localhost:${server.port}`);
console.log(`--- M3U Playlists ---`);
console.log(`- STRM:     http://localhost:${server.port}/strm`);
console.log(`- PPV:      http://localhost:${server.port}/ppv`);
console.log(`- GK:       http://localhost:${server.port}/gk`);
console.log(`- TIM:      http://localhost:${server.port}/tim`);
console.log(`- CHANNEL:  http://localhost:${server.port}/channel`);
console.log(`- CHANNEL2: http://localhost:${server.port}/channel2`);
console.log(`- CHANNEL3: http://localhost:${server.port}/channel3`);
console.log(`- CHANNEL4: http://localhost:${server.port}/channel4`);
console.log(`- CHANNEL5: http://localhost:${server.port}/channel5`);
console.log(`- CDN:      http://localhost:${server.port}/cdn`);
console.log(`- 247:      http://localhost:${server.port}/247`);
console.log(`- DAM:      http://localhost:${server.port}/dam`);
console.log(`- PIT:      http://localhost:${server.port}/pit`);
console.log(`- CINE:     http://localhost:${server.port}/cine`);
console.log(`- SPORTS:   http://localhost:${server.port}/sports`);
console.log(`- ALL:      http://localhost:${server.port}/all`);
console.log(`--- EPG (Electronic Program Guide) ---`);
console.log(`- Default:  http://localhost:${server.port}/epg`);
console.log(`- Channel:  http://localhost:${server.port}/channel/epg`);
console.log(`- XMLTV:    http://localhost:${server.port}/xmltv.php`);
console.log(`--- Xtream Codes API ---`);
console.log(`- API URL:  http://localhost:${server.port}/player_api.php`);
console.log(`- Users:    Use provider name as username (e.g. "channel5", "cdn", "channel4", "strm", "247", "dam", "all")`);
console.log(`- Password: "${config.xtreamPassword || "(any)"}" (configurable via XTREAM_PASSWORD)`);
