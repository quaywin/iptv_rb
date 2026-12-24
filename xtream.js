const {
  generateStrmPlaylist,
  generatePpvPlaylist,
  generateTimLivePlaylist,
  generateTimChannelsPlaylist,
  generateSportsbitePlaylist,
  generateChannel3Playlist,
  generateChannel4Playlist,
  generateChannel5Playlist,
  generateCdnPlaylist,
  generateGkPlaylist,
  generatePitPlaylist,
  generateCinePlaylist,
  generateDamPlaylist,
  generateSports247Playlist,
  generateLiveSportsPlaylist,
  generateCombinedPlaylist,
} = require("./generate");
const defaultConfig = require("./config");
const { hasM3uStreams, isValidM3u, getPlaylistCacheTtl } = require("./utils/helpers");
const {
  isAllCategory,
  decodeEpisodeId,
  getVodCategories,
  getVodStreams,
  getVodInfo,
  getSeriesCategories,
  getSeriesStreams,
  getSeriesInfo,
  buildVodResolverUrl,
  buildSeriesResolverUrl,
} = require("./providers/tmdb");

// Map alias -> Provider definition
const PROVIDER_MAP = {
  // STRM (Sports events)
  strm: { filename: "strm.m3u", generator: generateStrmPlaylist, title: "STRM Sports" },
  stream: { filename: "strm.m3u", generator: generateStrmPlaylist, title: "STRM Sports" },

  // PPV
  ppv: { filename: "ppv.m3u", generator: generatePpvPlaylist, title: "PPV Events" },

  // TimStreams
  tim: { filename: "tim.m3u", generator: generateTimLivePlaylist, title: "TimStreams Live" },
  "tim-live": { filename: "tim.m3u", generator: generateTimLivePlaylist, title: "TimStreams Live" },
  channel: { filename: "channels.m3u", generator: generateTimChannelsPlaylist, title: "Tim Channels" },
  channels: { filename: "channels.m3u", generator: generateTimChannelsPlaylist, title: "Tim Channels" },
  "tim-channels": { filename: "channels.m3u", generator: generateTimChannelsPlaylist, title: "Tim Channels" },

  // Channel 2 (Sportsbite)
  channel2: { filename: "channel2.m3u", generator: generateSportsbitePlaylist, title: "Sportsbite Channels" },
  sportsbite: { filename: "channel2.m3u", generator: generateSportsbitePlaylist, title: "Sportsbite Channels" },

  // Channel 3 (Vidcdn)
  channel3: { filename: "channel3.m3u", generator: generateChannel3Playlist, title: "VidCDN Channels" },
  vidcdn: { filename: "channel3.m3u", generator: generateChannel3Playlist, title: "VidCDN Channels" },

  // Channel 4 (Sports247 24/7 channels)
  channel4: { filename: "channel4.m3u", generator: generateChannel4Playlist, title: "Sports247 24/7 Channels" },
  c4: { filename: "channel4.m3u", generator: generateChannel4Playlist, title: "Sports247 24/7 Channels" },
  "sports247-channels": { filename: "channel4.m3u", generator: generateChannel4Playlist, title: "Sports247 24/7 Channels" },

  // Channel 5 (CDN Live TV 24/7 channels)
  channel5: { filename: "channel5.m3u", generator: generateChannel5Playlist, title: "CDN Live TV 24/7 Channels" },
  c5: { filename: "channel5.m3u", generator: generateChannel5Playlist, title: "CDN Live TV 24/7 Channels" },

  // CDN Live Events
  cdn: { filename: "cdn.m3u", generator: generateCdnPlaylist, title: "CDN Live Sports Events" },
  cdnlivetv: { filename: "cdn.m3u", generator: generateCdnPlaylist, title: "CDN Live Sports Events" },

  // Sports247 Live Events
  "247": { filename: "247.m3u", generator: generateSports247Playlist, title: "Sports247 Live Events" },
  sports247: { filename: "247.m3u", generator: generateSports247Playlist, title: "Sports247 Live Events" },

  // DAM / OnDemand
  dam: { filename: "dam.m3u", generator: generateDamPlaylist, title: "DAMITV" },
  ondemand: { filename: "dam.m3u", generator: generateDamPlaylist, title: "DAMITV" },
  damitv: { filename: "dam.m3u", generator: generateDamPlaylist, title: "DAMITV" },

  // Cinevid
  cine: { filename: "cine.m3u", generator: generateCinePlaylist, title: "Cinevid Sports" },
  cinevid: { filename: "cine.m3u", generator: generateCinePlaylist, title: "Cinevid Sports" },

  // PitSport
  pit: { filename: "pit.m3u", generator: generatePitPlaylist, title: "PitSport" },
  pitsport: { filename: "pit.m3u", generator: generatePitPlaylist, title: "PitSport" },

  // ReedStreams / GK
  gk: { filename: "gk.m3u", generator: generateGkPlaylist, title: "ReedStreams (GK)" },
  reed: { filename: "gk.m3u", generator: generateGkPlaylist, title: "ReedStreams (GK)" },

  // Combined Live Sports (only sport events, without 24/7 TV clutter)
  sports: { filename: "sports.m3u", generator: generateLiveSportsPlaylist, title: "Live Sports Combined" },
  sport: { filename: "sports.m3u", generator: generateLiveSportsPlaylist, title: "Live Sports Combined" },
  "live-sports": { filename: "sports.m3u", generator: generateLiveSportsPlaylist, title: "Live Sports Combined" },

  // Combined (All)
  all: { filename: "all.m3u", generator: generateCombinedPlaylist, title: "All Combined" },
};

// In-memory cache & in-flight deduplication for parsed Xtream data per provider
// providerKey -> { timestamp, ttlMs, categories, streams, streamMap, categoryStreams }
const xtreamCache = new Map();
const xtreamInFlight = new Map();

const RE_TVG_ID = /tvg-id="([^"]*)"/i;
const RE_TVG_NAME = /tvg-name="([^"]*)"/i;
const RE_TVG_LOGO = /tvg-logo="([^"]*)"/i;
const RE_GROUP_TITLE = /group-title="([^"]*)"/i;

/**
 * 32-bit positive integer hash function (djb2 variant)
 * Keeps integer within safe int32 range (1 to 1,000,000,000) to prevent Android/Java integer overflow.
 * Ensures stream_id remains consistent across requests and reloads for the same channel name/url.
 */
function hashStringToInt(str) {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash) + str.charCodeAt(i);
    hash |= 0;
  }
  return (Math.abs(hash) % 1000000000) + 1;
}

/**
 * Extract channel display name safely from #EXTINF line
 * Finds the first comma outside quotes to avoid slicing names containing commas.
 */
function extractExtinfTitle(line) {
  let inQuotes = false;
  for (let i = 8; i < line.length; i++) {
    if (line[i] === '"') {
      inQuotes = !inQuotes;
    } else if (line[i] === ',' && !inQuotes) {
      return line.slice(i + 1).trim();
    }
  }
  return "";
}

/**
 * Case-insensitive query param getter
 */
function getParam(params, key) {
  if (params.has(key)) return params.get(key);
  const target = key.toLowerCase();
  for (const [k, v] of params.entries()) {
    if (k.toLowerCase() === target) return v;
  }
  return null;
}

/**
 * Case-insensitive helper to extract search keyword from various parameter names used by different IPTV players
 */
function extractSearchQuery(params) {
  return (
    getParam(params, "search") ||
    getParam(params, "query") ||
    getParam(params, "q") ||
    getParam(params, "keyword") ||
    getParam(params, "search_term") ||
    getParam(params, "term") ||
    getParam(params, "text") ||
    getParam(params, "s") ||
    getParam(params, "filter") ||
    getParam(params, "find") ||
    getParam(params, "value") ||
    getParam(params, "search_value") ||
    getParam(params, "name") ||
    getParam(params, "title") ||
    getParam(params, "context") ||
    ""
  ).trim();
}

/**
 * Strip transient live-status prefixes (emojis/badges) so stream_id stays stable
 * when an upcoming match transitions to live.
 */
function normalizeStreamKeyName(name) {
  const cleaned = String(name || "")
    .replace(/^(?:[\s🔴🟢🟡🔵📺⚽🏈🏀🏒🥊⚾🏎️🎾🏏🎯🚴🤼🏆]+|\[?\s*LIVE\s*\]?\s*[:|-]?)/gi, "")
    .trim();
  return cleaned || String(name || "").trim();
}

const LIVE_NOW_CATEGORY_NAME = "🔴 LIVE NOW";
const SPORT_EMOJI_ORDER = ["⚽", "🏀", "🏎️", "🥊", "🎾", "🏈", "🏒", "⚾", "🏏", "🏉", "🏐", "⛳", "🎯", "🏆"];

function sortCategoryNames(names) {
  return [...names].sort((a, b) => {
    const isBottomA = a.startsWith("📺") || a === "General";
    const isBottomB = b.startsWith("📺") || b === "General";
    if (isBottomA !== isBottomB) return isBottomA ? 1 : -1;

    const idxA = SPORT_EMOJI_ORDER.findIndex(e => a.startsWith(e));
    const idxB = SPORT_EMOJI_ORDER.findIndex(e => b.startsWith(e));
    if (idxA !== -1 && idxB !== -1) {
      return idxA !== idxB ? idxA - idxB : a.localeCompare(b);
    }
    if (idxA !== -1) return -1;
    if (idxB !== -1) return 1;
    return a.localeCompare(b);
  });
}

/**
 * Parse raw M3U text into structured Xtream categories and streams
 */
function parseM3uToXtream(m3uContent) {
  const rawItems = [];
  let currentItem = null;
  let pos = 0;
  const len = m3uContent.length;

  while (pos < len) {
    let nl = m3uContent.indexOf("\n", pos);
    if (nl === -1) nl = len;
    const line = m3uContent.slice(pos, nl).trim();
    pos = nl + 1;
    if (!line) continue;

    if (line.startsWith("#EXTINF:")) {
      const tvgIdMatch = line.match(RE_TVG_ID);
      const tvgNameMatch = line.match(RE_TVG_NAME);
      const tvgLogoMatch = line.match(RE_TVG_LOGO);
      const groupTitleMatch = line.match(RE_GROUP_TITLE);

      const parsedTitle = extractExtinfTitle(line);
      const displayName = parsedTitle || (tvgNameMatch ? tvgNameMatch[1] : "Live Channel");

      currentItem = {
        name: displayName,
        tvgName: tvgNameMatch ? tvgNameMatch[1] : displayName,
        logo: tvgLogoMatch ? tvgLogoMatch[1] : "",
        groupTitle: (groupTitleMatch ? groupTitleMatch[1] : "General").trim() || "General",
        epgId: tvgIdMatch ? tvgIdMatch[1] : "",
      };
    } else if (line.charCodeAt(0) === 35 /* '#' */) {
      continue;
    } else if (currentItem) {
      rawItems.push({
        ...currentItem,
        url: line,
      });
      currentItem = null;
    }
  }

  // Build categories map with deterministic category_id hashes so IDs remain stable across refreshes
  const categoryNames = sortCategoryNames(Array.from(new Set(rawItems.map(it => it.groupTitle))));
  const categoryIdMap = new Map(); // groupTitle -> category_id string
  const usedCatIds = new Set();
  const categories = categoryNames.map((name) => {
    let catNum = hashStringToInt("cat|" + name);
    while (usedCatIds.has(catNum)) {
      catNum++;
    }
    usedCatIds.add(catNum);
    const catId = String(catNum);
    categoryIdMap.set(name, catId);
    return {
      category_id: catId,
      category_name: name,
      parent_id: 0,
    };
  });

  // Prepend virtual "🔴 LIVE NOW" category when any stream is currently live
  const hasLiveItems = rawItems.some(it => it.name.startsWith("🔴"));
  let liveNowCatId = null;
  if (hasLiveItems) {
    let catNum = hashStringToInt("cat|" + LIVE_NOW_CATEGORY_NAME);
    while (usedCatIds.has(catNum)) {
      catNum++;
    }
    usedCatIds.add(catNum);
    liveNowCatId = String(catNum);
    categories.unshift({
      category_id: liveNowCatId,
      category_name: LIVE_NOW_CATEGORY_NAME,
      parent_id: 0,
    });
  }

  // Build streams and lookup maps
  const streams = [];
  const streamMap = new Map(); // stream_id -> url
  const categoryStreams = new Map(); // category_id -> Array<stream>
  if (liveNowCatId) {
    categoryStreams.set(liveNowCatId, []);
  }
  const nowTs = String(Math.floor(Date.now() / 1000));

  const usedIds = new Set();

  rawItems.forEach((item, index) => {
    let streamId = hashStringToInt(`${normalizeStreamKeyName(item.name)}|${item.url}`);
    // Handle rare hash collisions
    while (usedIds.has(streamId)) {
      streamId++;
    }
    usedIds.add(streamId);

    const catId = categoryIdMap.get(item.groupTitle) || "1";
    const isLive = Boolean(liveNowCatId && item.name.startsWith("🔴"));
    const categoryIds = isLive ? [Number(liveNowCatId), Number(catId)] : [Number(catId)];

    const streamEntry = {
      num: index + 1,
      name: item.name,
      stream_type: "live",
      stream_id: streamId,
      stream_icon: item.logo,
      epg_channel_id: item.epgId || "",
      added: nowTs,
      category_id: catId,
      category_ids: categoryIds,
      custom_sid: "",
      tv_archive: 0,
      direct_source: "",
      tv_archive_duration: 0,
    };

    streams.push(streamEntry);
    streamMap.set(streamId, item.url);

    if (!categoryStreams.has(catId)) {
      categoryStreams.set(catId, []);
    }
    categoryStreams.get(catId).push(streamEntry);

    if (isLive) {
      categoryStreams.get(liveNowCatId).push(streamEntry);
    }
  });

  return {
    categories,
    streams,
    streamMap,
    categoryStreams,
  };
}

/**
 * Constant-time UTF-8 string comparison to avoid timing side-channels on password checks.
 */
function timingSafeEqualStr(a, b) {
  const enc = new TextEncoder();
  const ab = enc.encode(String(a));
  const bb = enc.encode(String(b));
  const maxLen = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (ab[i] || 0) ^ (bb[i] || 0);
  }
  return diff === 0;
}

/**
 * Authenticate username and password, resolve target provider key.
 * Fail-closed: empty passwords are always rejected, no hardcoded default password is used,
 * and when XTREAM_USERS is configured, direct provider-name logins are disabled.
 */
function authenticateUser(username, password, cfg) {
  const u = String(username || "").trim();
  const p = String(password || "").trim();
  if (!u || !p) {
    return { valid: false, error: "Invalid credentials" };
  }

  // 1. Strict custom user mapping in XTREAM_USERS (format: user1:pass1:provider1,user2:pass2:provider2)
  // Splits on the first and last colon so passwords containing ":" are supported.
  const usersConfig = String(cfg?.xtreamUsers || "").trim();
  if (usersConfig) {
    const pairs = usersConfig.split(",").map(s => s.trim()).filter(Boolean);
    for (const pair of pairs) {
      const firstColon = pair.indexOf(":");
      if (firstColon === -1) continue;
      const lastColon = pair.lastIndexOf(":");
      const confUser = pair.slice(0, firstColon).trim();
      const confPass = (lastColon > firstColon ? pair.slice(firstColon + 1, lastColon) : pair.slice(firstColon + 1)).trim();
      const confProvider = (lastColon > firstColon ? pair.slice(lastColon + 1) : "").trim();
      if (!confUser || !confPass) continue;
      if (confUser.toLowerCase() === u.toLowerCase()) {
        if (!timingSafeEqualStr(confPass, p)) {
          return { valid: false, error: "Invalid credentials" };
        }
        const resolvedProvider = confProvider ? confProvider.toLowerCase() : "all";
        if (!PROVIDER_MAP[resolvedProvider]) {
          return { valid: false, error: "Invalid credentials" };
        }
        return { valid: true, provider: resolvedProvider, username: confUser };
      }
    }
    return { valid: false, error: "Invalid credentials" };
  }

  // 2. Direct provider mapping (only when XTREAM_USERS is not configured and XTREAM_PASSWORD is non-empty)
  const expectedPassword = String(cfg?.xtreamPassword || "").trim();
  if (!expectedPassword) {
    return { valid: false, error: "Invalid credentials" };
  }

  const providerKey = u.toLowerCase();
  const providerDef = PROVIDER_MAP[providerKey];
  if (!providerDef || !timingSafeEqualStr(expectedPassword, p)) {
    return { valid: false, error: "Invalid credentials" };
  }

  return { valid: true, provider: providerKey, username: u };
}

/**
 * Get or parse Xtream structured data for a provider with caching and in-flight deduplication
 */
async function getOrLoadXtreamData(providerKey, getOrGeneratePlaylist, cfg) {
  const providerDef = PROVIDER_MAP[providerKey];
  if (!providerDef) return null;

  const now = Date.now();
  const ttlSec = getPlaylistCacheTtl(providerDef.filename, cfg.cacheTtl || 180);
  const ttlMs = ttlSec * 1000;
  const cached = xtreamCache.get(providerKey);

  if (cached && (now - cached.timestamp < (cached.ttlMs || ttlMs))) {
    return cached;
  }

  if (xtreamInFlight.has(providerKey)) {
    return xtreamInFlight.get(providerKey);
  }

  const loadPromise = (async () => {
    const m3uContent = await getOrGeneratePlaylist(providerDef.filename, providerDef.generator, providerKey);
    if (!isValidM3u(m3uContent)) {
      return cached || null;
    }

    const parsed = parseM3uToXtream(m3uContent);
    const entryTtlMs = hasM3uStreams(m3uContent) ? ttlMs : Math.min(ttlMs, 60 * 1000);
    const data = {
      timestamp: Date.now(),
      ttlMs: entryTtlMs,
      ...parsed,
    };

    xtreamCache.set(providerKey, data);
    return data;
  })().finally(() => {
    xtreamInFlight.delete(providerKey);
  });

  xtreamInFlight.set(providerKey, loadPromise);
  return loadPromise;
}

/**
 * Build CORS headers restricted to the configured origin (never falls back to wildcard "*").
 */
function getCorsHeaders(cfg) {
  const origin = String(cfg?.corsOrigin || defaultConfig.corsOrigin || "https://iptv-140.pages.dev").trim();
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Requested-With",
    "Vary": "Origin",
  };
}

const RESERVED_ROOT_SEGMENTS = new Set(["live", "movie", "vod", "series", "api"]);
const STREAM_PREFIX_SEGMENTS = new Set(["live", "movie", "vod", "series"]);

function safeDecodeSegment(value) {
  const raw = String(value || "");
  try {
    return decodeURIComponent(raw);
  } catch (_) {
    return null;
  }
}

/**
 * Redact passwords from URL pathname and query string before writing access logs.
 */
function sanitizeLogUrl(url) {
  const parts = url.pathname.split("/");
  const nonEmpty = parts.filter(Boolean);

  if (nonEmpty.length >= 4 && STREAM_PREFIX_SEGMENTS.has(nonEmpty[0].toLowerCase())) {
    let seen = 0;
    for (let i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      seen++;
      if (seen === 3) {
        parts[i] = "***";
        break;
      }
    }
  } else if (
    nonEmpty.length === 3 &&
    !RESERVED_ROOT_SEGMENTS.has(nonEmpty[0].toLowerCase()) &&
    /^\d+(?:\.(?:ts|m3u8|mp4|mkv))?$/i.test(nonEmpty[2])
  ) {
    let seen = 0;
    for (let i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      seen++;
      if (seen === 2) {
        parts[i] = "***";
        break;
      }
    }
  }

  const maskedParams = new URLSearchParams();
  for (const [k, v] of url.searchParams.entries()) {
    const lk = k.toLowerCase();
    maskedParams.append(k, (lk === "password" || lk === "p") ? "***" : v);
  }
  const qs = maskedParams.toString();
  return `${parts.join("/")}${qs ? `?${qs}` : ""}`;
}

function resolveServerInfo(req, url, timezone = "Asia/Ho_Chi_Minh") {
  const xfProto = req.headers.get("x-forwarded-proto")?.split(",")[0].trim();
  const protocol = (xfProto || (url.protocol ? url.protocol.replace(":", "") : "http")).toLowerCase();

  const xfHost = req.headers.get("x-forwarded-host")?.split(",")[0].trim();
  const xfPort = req.headers.get("x-forwarded-port")?.split(",")[0].trim();
  let host = url.hostname || "localhost";
  let port = url.port || xfPort || "";

  if (xfHost) {
    try {
      const parsedHost = new URL(`${protocol}://${xfHost}`);
      host = parsedHost.hostname || host;
      port = parsedHost.port || xfPort || (protocol === "https" ? "443" : "80");
    } catch (_) {
      host = xfHost.split(":")[0] || host;
      port = xfPort || (protocol === "https" ? "443" : "80");
    }
  }

  if (!port) {
    port = protocol === "https" ? "443" : "80";
  }

  let timeNow = new Date().toISOString().replace("T", " ").substring(0, 19);
  try {
    timeNow = new Intl.DateTimeFormat("sv-SE", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date());
  } catch (_) {}

  return {
    url: host,
    port: String(port),
    https_port: "443",
    server_protocol: protocol,
    rtmp_port: "8880",
    timezone,
    timestamp_now: Math.floor(Date.now() / 1000),
    time_now: timeNow,
    process: true,
  };
}

function shouldRejectBulkVod(config, userAgent) {
  const mode = config?.disableBulkVod;
  if (mode === true || mode === "true" || mode === "1") return true;
  if (mode === false || mode === "false" || mode === "0") return false;
  return /\bowntv\b/i.test(userAgent || "");
}

function getCacheVersion(cfg) {
  const raw = String(cfg?.cacheVersion || "v2").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48);
  return raw || "v2";
}

function buildCanonicalTmdbCacheKey(origin, action, params, cacheVersion = "v2") {
  const entries = [];
  for (const [k, v] of params.entries()) {
    const lk = k.toLowerCase();
    if (lk === "username" || lk === "u" || lk === "password" || lk === "p" || lk === "action") {
      continue;
    }
    entries.push([lk, String(v)]);
  }
  entries.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  const qs = new URLSearchParams(entries).toString();
  return `${origin}/__cache/xtream/${cacheVersion}/tmdb/${encodeURIComponent(action)}${qs ? `?${qs}` : ""}`;
}

async function handleLiveStreamPlayback({ username, password, rawStream, config, getOrGeneratePlaylist, timeStr, userAgent, corsHeaders }) {
  const streamIdMatch = rawStream.match(/^(\d+)/);
  if (!streamIdMatch) {
    console.warn(`[XTREAM:UNSUPPORTED ${timeStr}] ⚠️ Invalid live stream format requested: "${rawStream}" (User: "${username}", App: "${userAgent}")`);
    return new Response("Invalid stream id", { status: 400, headers: corsHeaders });
  }

  const streamId = parseInt(streamIdMatch[1], 10);
  const auth = authenticateUser(username, password, config);
  if (!auth.valid) {
    return new Response("Unauthorized", { status: 401, headers: corsHeaders });
  }

  const providerKey = auth.provider;
  const xtreamData = await getOrLoadXtreamData(providerKey, getOrGeneratePlaylist, config);
  const targetUrl = xtreamData?.streamMap?.get(streamId);

  if (!targetUrl) {
    console.warn(`[XTREAM ${timeStr}] ❌ Live Stream #${streamId} not found in provider "${providerKey}"`);
    return new Response("Stream not found or expired", { status: 404, headers: corsHeaders });
  }

  console.log(`[XTREAM ${timeStr}] ▶️ PLAY Live stream #${streamId} (${auth.username}) -> 302 Redirect to ${targetUrl}`);
  return new Response(null, {
    status: 302,
    headers: {
      ...corsHeaders,
      Location: targetUrl,
    },
  });
}

/**
 * Main Xtream Codes router and request handler
 */
async function handleXtreamRequest({ req, url, config = defaultConfig, getOrGeneratePlaylist, edgeCache = null, catalogLoader = null }) {
  const pathname = url.pathname.toLowerCase();
  const method = req.method ? req.method.toUpperCase() : "GET";
  const userAgent = req.headers.get("user-agent") || "none";
  const clientIp = req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for") || req.headers.get("x-real-ip") || "";
  const timeStr = new Date().toISOString().substring(11, 19);
  const CORS_HEADERS = getCorsHeaders(config);

  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  // 1. Handle /player_api.php only (legacy /panel_api.php removed)
  if (pathname === "/player_api.php" || pathname.endsWith("/player_api.php")) {
    let params = url.searchParams;

    // Parse form-data or JSON body on POST requests
    if (method === "POST") {
      try {
        const contentType = req.headers.get("content-type") || "";
        if (contentType.includes("application/json")) {
          const body = await req.json();
          if (body && typeof body === "object" && !Array.isArray(body)) {
            params = new URLSearchParams(url.searchParams);
            for (const [k, v] of Object.entries(body)) {
              params.set(k, String(v));
            }
          }
        } else if (contentType.includes("multipart/form-data")) {
          const formData = await req.formData();
          params = new URLSearchParams(url.searchParams);
          for (const [k, v] of formData.entries()) {
            if (typeof v === "string") {
              params.set(k, v);
            }
          }
        } else if (contentType.includes("application/x-www-form-urlencoded")) {
          const formText = await req.text();
          const formParams = new URLSearchParams(formText);
          params = new URLSearchParams(url.searchParams);
          for (const [k, v] of formParams.entries()) {
            params.set(k, v);
          }
        }
      } catch (e) {
        console.warn("Failed to parse POST body for player_api.php:", e.message);
      }
    }

    const username = getParam(params, "username") || getParam(params, "u");
    const password = getParam(params, "password") || getParam(params, "p");
    const action = getParam(params, "action");

    // Mask password in logs
    const safeParams = {};
    for (const [k, v] of params.entries()) {
      safeParams[k] = (k.toLowerCase() === "password" || k.toLowerCase() === "p") ? "***" : v;
    }
    console.log(`[XTREAM ${timeStr}] 📥 ${method} ${pathname} | App: "${userAgent}"${clientIp ? " | IP: " + clientIp : ""}`);
    console.log(`[XTREAM ${timeStr}] 🔍 Action: "${action || "auth"}" | User: "${username || ""}" | Params:`, JSON.stringify(safeParams));

    const auth = authenticateUser(username, password, config);
    if (!auth.valid) {
      console.warn(`[XTREAM ${timeStr}] ❌ Auth failed for user "${username}": ${auth.error}`);
      return Response.json(
        { user_info: { auth: 0, status: "Disabled", message: auth.error } },
        { status: 200, headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } }
      );
    }

    const providerKey = auth.provider;
    console.log(`[XTREAM ${timeStr}] 🔑 Auth OK: user "${username}" (Provider: ${providerKey})`);

    // Auth & General Server/User Info (does not load live M3U playlist)
    if (!action) {
      console.log(`[XTREAM ${timeStr}] ℹ️ Server/User Info returned for user "${auth.username}" (Provider: ${providerKey})`);

      return Response.json({
        user_info: {
          username: auth.username,
          password: password || "",
          message: `Connected to ${PROVIDER_MAP[providerKey].title}`,
          auth: 1,
          status: "Active",
          exp_date: "1999999999",
          is_trial: "0",
          active_cons: "0",
          created_at: "1600000000",
          max_connections: "5",
          allowed_output_formats: ["m3u8", "ts", "mp4", "mkv"],
        },
        server_info: resolveServerInfo(req, url, config.timezone || "Asia/Ho_Chi_Minh"),
      }, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    // Helper to read/write edgeCache for read-only Xtream JSON responses
    const tryEdgeMatch = async (cacheKey) => {
      if (!edgeCache) return null;
      try {
        return await edgeCache.match(cacheKey);
      } catch (_) {
        return null;
      }
    };
    const tryEdgePut = (cacheKey, response) => {
      if (!edgeCache || !cacheKey) return response;
      try {
        edgeCache.put(cacheKey, response.clone());
      } catch (_) {}
      return response;
    };

    const providerDef = PROVIDER_MAP[providerKey];
    const liveCacheTtl = getPlaylistCacheTtl(providerDef?.filename, config.cacheTtl || 180);
    const cacheVersion = getCacheVersion(config);

    // Action: get_live_categories
    if (action === "get_live_categories") {
      const cacheKey = `${url.origin}/__cache/xtream/${cacheVersion}/live/${encodeURIComponent(providerKey)}/get_live_categories`;
      const cachedRes = await tryEdgeMatch(cacheKey);
      if (cachedRes) return cachedRes;

      const xtreamData = await getOrLoadXtreamData(providerKey, getOrGeneratePlaylist, config);
      const categories = xtreamData?.categories || [];
      console.log(`[XTREAM ${timeStr}] 📺 get_live_categories -> ${categories.length} categories`);
      return tryEdgePut(cacheKey, Response.json(categories, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": `public, max-age=${liveCacheTtl}, s-maxage=${liveCacheTtl}`,
        },
      }));
    }

    // Action: get_live_streams
    if (action === "get_live_streams") {
      const catId = getParam(params, "category_id");
      const cacheKey = `${url.origin}/__cache/xtream/${cacheVersion}/live/${encodeURIComponent(providerKey)}/get_live_streams?cat=${encodeURIComponent(catId || "all")}`;
      const cachedRes = await tryEdgeMatch(cacheKey);
      if (cachedRes) return cachedRes;

      const xtreamData = await getOrLoadXtreamData(providerKey, getOrGeneratePlaylist, config);
      let streams = [];
      if (!isAllCategory(catId) && xtreamData?.categoryStreams) {
        streams = xtreamData.categoryStreams.get(catId) || [];
      } else {
        streams = xtreamData?.streams || [];
      }

      console.log(`[XTREAM ${timeStr}] 📺 get_live_streams (category: "${catId || "all"}") -> ${streams.length} streams`);
      return tryEdgePut(cacheKey, Response.json(streams, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": `public, max-age=${liveCacheTtl}, s-maxage=${liveCacheTtl}`,
        },
      }));
    }

    // Action: VOD Movie Categories
    if (action === "get_vod_categories") {
      const cacheKey = buildCanonicalTmdbCacheKey(url.origin, action, params, cacheVersion);
      const cachedRes = await tryEdgeMatch(cacheKey);
      if (cachedRes) return cachedRes;

      const categories = await getVodCategories(config?.tmdbApiKey);
      console.log(`[XTREAM ${timeStr}] 🎬 get_vod_categories -> ${categories.length} categories`);
      return tryEdgePut(cacheKey, Response.json(categories, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=3600, s-maxage=21600",
        },
      }));
    }

    // Action: VOD Movie Streams
    if (action === "get_vod_streams") {
      const catId = getParam(params, "category_id");
      const pageRaw = getParam(params, "page");
      const hasPageParam = pageRaw !== null && pageRaw !== undefined && pageRaw !== "";
      const page = Math.max(1, parseInt(pageRaw || "1", 10) || 1);
      const search = extractSearchQuery(params);

      // Block bulk load-all requests when disableBulkVod applies (true, or "auto" for OwnTV).
      // Returns HTTP 501, triggering native sliceByCategory fallback in OwnTV while allowing standard players.
      const rejectBulkVod = shouldRejectBulkVod(config, userAgent);
      const isBulkRequest = isAllCategory(catId) && !hasPageParam && !search;
      if (isBulkRequest && rejectBulkVod) {
        console.log(`[XTREAM ${timeStr}] 🚫 Bulk get_vod_streams rejected (501) to force per-category sync`);
        return Response.json(
          {
            error: "Bulk VOD stream loading is disabled to prevent Cloudflare subrequest limits. Please query per category_id.",
            status: 501,
          },
          {
            status: 501,
            headers: {
              ...CORS_HEADERS,
              "Content-Type": "application/json; charset=utf-8",
            },
          }
        );
      }

      const cacheKey = buildCanonicalTmdbCacheKey(url.origin, action, params, cacheVersion);
      const cachedRes = await tryEdgeMatch(cacheKey);
      if (cachedRes) return cachedRes;

      const streams = await getVodStreams(catId, config?.tmdbApiKey, page, search, hasPageParam, catalogLoader);
      const totalCount = streams._totalCount !== undefined ? streams._totalCount : (hasPageParam ? 1000 : streams.length);
      console.log(`[XTREAM ${timeStr}] 🎬 get_vod_streams (category: "${catId || "all"}", page: ${page}, search: "${search || ""}") -> ${streams.length} movies`);
      const res = Response.json(streams, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": streams.length > 0 ? "public, max-age=1800, s-maxage=21600" : "no-store",
          "X-Page": String(page),
          "X-Per-Page": hasPageParam ? "20" : String(streams.length),
          "X-Total-Count": String(totalCount),
        },
      });
      return streams.length > 0 ? tryEdgePut(cacheKey, res) : res;
    }

    // Action: VOD Info
    if (action === "get_vod_info") {
      const vodId = String(getParam(params, "vod_id") || getParam(params, "stream_id") || "").trim();
      if (!vodId || !/^\d+$/.test(vodId)) {
        return Response.json({}, { status: 200, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } });
      }
      const cacheKey = buildCanonicalTmdbCacheKey(url.origin, action, params, cacheVersion);
      const cachedRes = await tryEdgeMatch(cacheKey);
      if (cachedRes) return cachedRes;

      const info = await getVodInfo(vodId, config?.tmdbApiKey, catalogLoader);
      const cacheable = Boolean(info?.info && !info._isFallback);
      console.log(`[XTREAM ${timeStr}] 🎬 get_vod_info (vodId: ${vodId}) -> "${info?.info?.name || "unknown"}"${info?._isFallback ? " [fallback]" : ""}`);
      const res = Response.json(info, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": cacheable ? "public, max-age=1800, s-maxage=21600" : "no-store",
        },
      });
      return cacheable ? tryEdgePut(cacheKey, res) : res;
    }

    // Action: Series Categories
    if (action === "get_series_categories") {
      const cacheKey = buildCanonicalTmdbCacheKey(url.origin, action, params, cacheVersion);
      const cachedRes = await tryEdgeMatch(cacheKey);
      if (cachedRes) return cachedRes;

      const categories = await getSeriesCategories(config?.tmdbApiKey);
      console.log(`[XTREAM ${timeStr}] 🍿 get_series_categories -> ${categories.length} categories`);
      return tryEdgePut(cacheKey, Response.json(categories, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=3600, s-maxage=21600",
        },
      }));
    }

    // Action: Series Streams (supports get_series and get_series_streams alias)
    if (action === "get_series" || action === "get_series_streams") {
      const catId = getParam(params, "category_id");
      const pageRaw = getParam(params, "page");
      const hasPageParam = pageRaw !== null && pageRaw !== undefined && pageRaw !== "";
      const page = Math.max(1, parseInt(pageRaw || "1", 10) || 1);
      const search = extractSearchQuery(params);

      // Block bulk load-all series requests when disableBulkVod applies (true, or "auto" for OwnTV).
      // Returns HTTP 501, triggering native sliceByCategory fallback in OwnTV while allowing standard players.
      const rejectBulkVod = shouldRejectBulkVod(config, userAgent);
      const isBulkRequest = isAllCategory(catId) && !hasPageParam && !search;
      if (isBulkRequest && rejectBulkVod) {
        console.log(`[XTREAM ${timeStr}] 🚫 Bulk get_series rejected (501) to force per-category sync`);
        return Response.json(
          {
            error: "Bulk series stream loading is disabled to prevent Cloudflare subrequest limits. Please query per category_id.",
            status: 501,
          },
          {
            status: 501,
            headers: {
              ...CORS_HEADERS,
              "Content-Type": "application/json; charset=utf-8",
            },
          }
        );
      }

      const cacheKey = buildCanonicalTmdbCacheKey(url.origin, "get_series", params, cacheVersion);
      const cachedRes = await tryEdgeMatch(cacheKey);
      if (cachedRes) return cachedRes;

      const series = await getSeriesStreams(catId, config?.tmdbApiKey, page, search, hasPageParam, catalogLoader);
      const totalCount = series._totalCount !== undefined ? series._totalCount : (hasPageParam ? 1000 : series.length);
      console.log(`[XTREAM ${timeStr}] 🍿 get_series (category: "${catId || "all"}", page: ${page}, search: "${search || ""}") -> ${series.length} series`);
      const res = Response.json(series, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": series.length > 0 ? "public, max-age=1800, s-maxage=21600" : "no-store",
          "X-Page": String(page),
          "X-Per-Page": hasPageParam ? "20" : String(series.length),
          "X-Total-Count": String(totalCount),
        },
      });
      return series.length > 0 ? tryEdgePut(cacheKey, res) : res;
    }

    // Action: Search (search / search_vod / search_series)
    if (action === "search" || action === "search_vod" || action === "search_series") {
      const cacheKey = buildCanonicalTmdbCacheKey(url.origin, action, params, cacheVersion);
      const cachedRes = await tryEdgeMatch(cacheKey);
      if (cachedRes) return cachedRes;

      const type = (
        getParam(params, "type") ||
        getParam(params, "search_type") ||
        getParam(params, "stream_type") ||
        getParam(params, "media_type") ||
        getParam(params, "content_type") ||
        getParam(params, "section") ||
        getParam(params, "mode") ||
        getParam(params, "tab") ||
        ""
      ).toLowerCase();
      const query = extractSearchQuery(params);
      const page = Math.max(1, parseInt(getParam(params, "page") || "1", 10) || 1);

      const isSeries =
        action === "search_series" ||
        type.includes("series") ||
        type.includes("tv") ||
        type.includes("show");

      if (isSeries) {
        const series = await getSeriesStreams(null, config?.tmdbApiKey, page, query, true, catalogLoader);
        console.log(`[XTREAM ${timeStr}] 🔎 ${action} [SERIES] (query: "${query}", page: ${page}) -> ${series.length} series`);
        const res = Response.json(series, {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": series.length > 0 ? "public, max-age=1800, s-maxage=21600" : "no-store",
            "X-Page": String(page),
            "X-Per-Page": "20",
            "X-Total-Count": String(series._totalCount !== undefined ? series._totalCount : series.length),
          },
        });
        return series.length > 0 ? tryEdgePut(cacheKey, res) : res;
      }

      // Default search: VOD (movies) only - strict separation between VOD and Series schemas
      const streams = await getVodStreams(null, config?.tmdbApiKey, page, query, true, catalogLoader);
      console.log(`[XTREAM ${timeStr}] 🔎 ${action} [VOD] (query: "${query}", page: ${page}) -> ${streams.length} movies`);
      const res = Response.json(streams, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": streams.length > 0 ? "public, max-age=1800, s-maxage=21600" : "no-store",
          "X-Page": String(page),
          "X-Per-Page": "20",
          "X-Total-Count": String(streams._totalCount !== undefined ? streams._totalCount : streams.length),
        },
      });
      return streams.length > 0 ? tryEdgePut(cacheKey, res) : res;
    }

    // Action: Series Info
    if (action === "get_series_info") {
      const seriesId = String(getParam(params, "series_id") || getParam(params, "stream_id") || "").trim();
      if (!seriesId || !/^\d+$/.test(seriesId)) {
        return Response.json({}, { status: 200, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } });
      }
      const cacheKey = buildCanonicalTmdbCacheKey(url.origin, action, params, cacheVersion);
      const cachedRes = await tryEdgeMatch(cacheKey);
      if (cachedRes) return cachedRes;

      const info = await getSeriesInfo(seriesId, config?.tmdbApiKey, catalogLoader);
      const cacheable = Boolean(info?.info && !info._isFallback);
      console.log(`[XTREAM ${timeStr}] 🍿 get_series_info (seriesId: ${seriesId}) -> "${info?.info?.name || "unknown"}" (${info?.seasons?.length || 0} seasons)${info?._isFallback ? " [fallback]" : ""}`);
      const res = Response.json(info, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": cacheable ? "public, max-age=1800, s-maxage=21600" : "no-store",
        },
      });
      return cacheable ? tryEdgePut(cacheKey, res) : res;
    }

    // Action: EPG listings (get_short_epg, get_simple_data_table, get_all_epg)
    if (action === "get_short_epg" || action === "get_simple_data_table" || action === "get_all_epg") {
      console.log(`[XTREAM ${timeStr}] 📅 EPG action "${action}" requested (user: "${username}") -> returned empty epg_listings`);
      return Response.json({ epg_listings: [] }, {
        status: 200,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8" },
      });
    }

    // Fallback: Default status response for unsupported / unrecognized action
    console.warn(
      `[XTREAM:UNSUPPORTED ${timeStr}] ⚠️ Unhandled action requested: "${action || "none"}" | User: "${username}" | App: "${userAgent}" | Params:`,
      JSON.stringify(safeParams)
    );
    return Response.json({
      user_info: { auth: 1, status: "Active" },
      message: `Action "${action || "none"}" is not implemented`,
    }, {
      status: 200,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8" },
    });
  }

  // 2. Handle /live/:username/:password/:streamId (.ts | .m3u8 | raw id)
  if (pathname.startsWith("/live/")) {
    const parts = url.pathname.split("/").filter(Boolean); // ['live', username, password, streamId]
    if (parts.length >= 4) {
      const username = safeDecodeSegment(parts[1]);
      const password = safeDecodeSegment(parts[2]);
      if (username === null || password === null) {
        return new Response("Unauthorized", { status: 401, headers: CORS_HEADERS });
      }
      return handleLiveStreamPlayback({
        username,
        password,
        rawStream: parts[3],
        config,
        getOrGeneratePlaylist,
        timeStr,
        userAgent,
        corsHeaders: CORS_HEADERS,
      });
    }
  }

  // 3. Handle /movie/:username/:password/:streamId (.mp4 | .mkv | .m3u8 | raw id; /vod/ alias removed)
  if (pathname.startsWith("/movie/")) {
    const parts = url.pathname.split("/").filter(Boolean); // ['movie', username, password, streamId]
    if (parts.length >= 4) {
      const username = safeDecodeSegment(parts[1]);
      const password = safeDecodeSegment(parts[2]);
      const rawStream = parts[3];

      const streamIdMatch = rawStream.match(/^(\d+)/);
      if (!streamIdMatch) {
        console.warn(`[XTREAM:UNSUPPORTED ${timeStr}] ⚠️ Invalid movie stream format requested: "${rawStream}" (User: "${username || ""}", App: "${userAgent}")`);
        return new Response("Invalid movie id", { status: 400, headers: CORS_HEADERS });
      }

      if (username === null || password === null) {
        return new Response("Unauthorized", { status: 401, headers: CORS_HEADERS });
      }
      const streamId = parseInt(streamIdMatch[1], 10);
      const auth = authenticateUser(username, password, config);
      if (!auth.valid) {
        return new Response("Unauthorized", { status: 401, headers: CORS_HEADERS });
      }

      // Build target video resolver URL
      const targetUrl = buildVodResolverUrl(streamId, config?.vodResolverUrl);
      if (targetUrl.includes("your-proxy-domain.com")) {
        console.error(`[XTREAM:CONFIG_ERROR ${timeStr}] ❌ VOD_RESOLVER_URL is not set in Cloudflare Pages environment variables! Falling back to unconfigured placeholder: ${targetUrl}`);
      }
      console.log(`[XTREAM ${timeStr}] ▶️ PLAY Movie #${streamId} (${auth.username}) -> 302 Redirect to ${targetUrl}`);

      return new Response(null, {
        status: 302,
        headers: {
          ...CORS_HEADERS,
          Location: targetUrl,
        },
      });
    }
  }

  // 4. Handle /series/:username/:password/:episodeId (.mp4 | .mkv | .m3u8 | raw id)
  if (pathname.startsWith("/series/")) {
    const parts = url.pathname.split("/").filter(Boolean); // ['series', username, password, episodeId]
    if (parts.length >= 4) {
      const username = safeDecodeSegment(parts[1]);
      const password = safeDecodeSegment(parts[2]);
      const rawStream = parts[3];

      const decoded = decodeEpisodeId(rawStream);
      if (!decoded || !decoded.seriesId) {
        console.warn(`[XTREAM:UNSUPPORTED ${timeStr}] ⚠️ Invalid series episode format requested: "${rawStream}" (User: "${username || ""}", App: "${userAgent}")`);
        return new Response("Invalid episode id", { status: 400, headers: CORS_HEADERS });
      }

      if (username === null || password === null) {
        return new Response("Unauthorized", { status: 401, headers: CORS_HEADERS });
      }
      const auth = authenticateUser(username, password, config);
      if (!auth.valid) {
        return new Response("Unauthorized", { status: 401, headers: CORS_HEADERS });
      }

      const { seriesId, season: sNum, episode: epNum } = decoded;

      // Build target series video resolver URL
      const targetUrl = buildSeriesResolverUrl(seriesId, sNum, epNum, config?.seriesResolverUrl);
      if (targetUrl.includes("your-proxy-domain.com")) {
        console.error(`[XTREAM:CONFIG_ERROR ${timeStr}] ❌ SERIES_RESOLVER_URL is not set in Cloudflare Pages environment variables! Falling back to unconfigured placeholder: ${targetUrl}`);
      }
      console.log(`[XTREAM ${timeStr}] ▶️ PLAY Series episode #${rawStream} (Series: ${seriesId}, S${sNum}E${epNum}) (${auth.username}) -> 302 Redirect to ${targetUrl}`);

      return new Response(null, {
        status: 302,
        headers: {
          ...CORS_HEADERS,
          Location: targetUrl,
        },
      });
    }
  }

  // 4b. Handle root Xtream Live shortcut /:username/:password/:streamId (.ts | .m3u8 | raw id)
  {
    const parts = url.pathname.split("/").filter(Boolean);
    if (
      parts.length === 3 &&
      !RESERVED_ROOT_SEGMENTS.has(parts[0].toLowerCase()) &&
      /^\d+(?:\.(?:ts|m3u8))?$/i.test(parts[2])
    ) {
      const username = safeDecodeSegment(parts[0]);
      const password = safeDecodeSegment(parts[1]);
      if (username === null || password === null) {
        return new Response("Unauthorized", { status: 401, headers: CORS_HEADERS });
      }
      return handleLiveStreamPlayback({
        username,
        password,
        rawStream: parts[2],
        config,
        getOrGeneratePlaylist,
        timeStr,
        userAgent,
        corsHeaders: CORS_HEADERS,
      });
    }
  }

  // 5. Handle Xtream XMLTV EPG endpoint (/xmltv.php - requires authentication; /get.php removed)
  if (pathname === "/xmltv.php" || pathname.endsWith("/xmltv.php")) {
    const username = getParam(url.searchParams, "username") || getParam(url.searchParams, "u");
    const password = getParam(url.searchParams, "password") || getParam(url.searchParams, "p");
    const auth = authenticateUser(username, password, config);
    if (!auth.valid) {
      console.warn(`[XTREAM ${timeStr}] ❌ Unauthorized /xmltv.php request for user "${username || ""}"`);
      return new Response("Unauthorized", { status: 401, headers: CORS_HEADERS });
    }

    console.log(`[XTREAM ${timeStr}] 📅 XMLTV EPG download requested via ${pathname} (user: "${auth.username}", App: "${userAgent}")`);

    const rawCountry = getParam(url.searchParams, "country");
    let targetEpgUrl = "";
    if (rawCountry !== null && rawCountry.trim() !== "") {
      const normalizedCountry = rawCountry.toLowerCase().trim();
      if (!/^[a-z]{2}$/.test(normalizedCountry)) {
        return new Response("Invalid country code", { status: 400, headers: CORS_HEADERS });
      }
      targetEpgUrl = `https://iptv-epg.org/files/epg-${normalizedCountry}.xml.gz`;
    } else {
      const epgSources = (config?.timEpgUrl || config?.epgUrl || "https://iptv-epg.org/files/epg-us.xml.gz").split(",");
      targetEpgUrl = epgSources[0].trim();
    }

    if (url.searchParams.get("redirect") === "true") {
      return new Response(null, {
        status: 302,
        headers: {
          ...CORS_HEADERS,
          Location: targetEpgUrl,
        },
      });
    }

    try {
      const upstreamRes = await fetch(targetEpgUrl, {
        headers: { "User-Agent": config?.userAgent || "Mozilla/5.0" },
      });
      if (upstreamRes.ok) {
        const upstreamType = (upstreamRes.headers.get("content-type") || "").toLowerCase();
        const isGzipUpstream = targetEpgUrl.endsWith(".gz") || upstreamType.includes("gzip");
        const wantsRawGz = pathname.endsWith(".gz");
        const acceptEncoding = (req.headers.get("accept-encoding") || "").toLowerCase();

        if (isGzipUpstream && !wantsRawGz) {
          if (acceptEncoding.includes("gzip")) {
            return new Response(upstreamRes.body, {
              status: 200,
              headers: {
                ...CORS_HEADERS,
                "Content-Type": "application/xml; charset=utf-8",
                "Content-Encoding": "gzip",
                "Vary": "Accept-Encoding",
                "Cache-Control": "public, max-age=3600, s-maxage=3600",
              },
            });
          }
          if (typeof DecompressionStream !== "undefined" && upstreamRes.body) {
            const decompressedStream = upstreamRes.body.pipeThrough(new DecompressionStream("gzip"));
            return new Response(decompressedStream, {
              status: 200,
              headers: {
                ...CORS_HEADERS,
                "Content-Type": "application/xml; charset=utf-8",
                "Cache-Control": "public, max-age=3600, s-maxage=3600",
              },
            });
          }
        }

        return new Response(upstreamRes.body, {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            "Content-Type": upstreamRes.headers.get("content-type") || "application/gzip",
            "Content-Disposition": `attachment; filename="${targetEpgUrl.split("/").pop() || "epg.xml.gz"}"`,
            "Cache-Control": "public, max-age=3600, s-maxage=3600",
          },
        });
      }
    } catch (e) {
      console.warn(`Upstream EPG streaming failed, falling back to 302 redirect:`, e.message);
    }

    return new Response(null, {
      status: 302,
      headers: {
        ...CORS_HEADERS,
        Location: targetEpgUrl,
      },
    });
  }

  return null;
}

module.exports = {
  PROVIDER_MAP,
  authenticateUser,
  parseM3uToXtream,
  sanitizeLogUrl,
  handleXtreamRequest,
};
