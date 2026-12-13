const { generateStrmPlaylist, fetchStrmStreamList } = require("./providers/strm");
const { generatePpvPlaylist, fetchPpvStreamList } = require("./providers/ppv");
const { generateTimChannelsPlaylist, fetchTimChannelsList, getChannelCountry } = require("./providers/tim-channels");
const { generateTimLivePlaylist, fetchTimStreamList, resolveTimEventStream } = require("./providers/tim-live");
const { generateGkPlaylist, fetchGkStreamList } = require("./providers/gk");
const { generateSportsbitePlaylist, fetchSportsbiteChannels } = require("./providers/channel2");
const { generatePitPlaylist, fetchPitStreamList } = require("./providers/pit");
const { generateCinePlaylist, fetchCineStreamList } = require("./providers/cine");
const { generateChannel3Playlist, fetchChannel3List, getVidcdnChannelCountry } = require("./providers/channel3");
const { generateDamPlaylist, fetchDamStreamList, generateOndemandPlaylist } = require("./providers/dam");
const { generateSports247Playlist, fetchSports247Events } = require("./providers/sports247");
const { generateChannel4Playlist, fetchSports247Channels, getSports247ChannelCountry } = require("./providers/channel4");
const { generateChannel5Playlist, fetchCdnChannelsList, getCdnChannelCountry } = require("./providers/channel5");
const { generateCdnPlaylist, fetchCdnEventsList } = require("./providers/cdn");

const { hasM3uStreams } = require("./utils/helpers");

/**
 * Generate combined live sports playlist (only live sport events, omitting 5,000+ 24/7 TV channels)
 */
async function generateLiveSportsPlaylist(customConfig = {}) {
  const compositeConfig = {
    ...customConfig,
    isComposite: true,
    timeout: Math.min(customConfig.timeout || 3000, 3000),
    timResolveLimit: customConfig.timResolveLimit || 6,
  };
  const getSub = (filename, generator) => {
    if (typeof customConfig.getCachedPlaylist === "function") {
      return customConfig.getCachedPlaylist(filename, () => generator(compositeConfig));
    }
    return generator(compositeConfig);
  };

  const sources = [
    ["247.m3u", generateSports247Playlist, "Sports247"],
    ["cdn.m3u", generateCdnPlaylist, "CDN Events"],
    ["strm.m3u", generateStrmPlaylist, "STRM"],
    ["ppv.m3u", generatePpvPlaylist, "PPV"],
    ["dam.m3u", generateDamPlaylist, "DAM"],
    ["pit.m3u", generatePitPlaylist, "PitSport"],
    ["cine.m3u", generateCinePlaylist, "Cinevid"],
    ["gk.m3u", generateGkPlaylist, "GK"],
    ["tim.m3u", generateTimLivePlaylist, "Tim Live"],
  ];

  let successCount = 0;
  const results = await Promise.all(
    sources.map(([filename, gen, label]) =>
      getSub(filename, gen)
        .then(res => {
          if (res) successCount++;
          return res;
        })
        .catch(e => {
          console.error(`${label} error in live sports:`, e.message);
          return "";
        })
    )
  );

  if (successCount === 0) {
    throw new Error("All live sports providers failed");
  }

  const parts = results
    .filter(p => hasM3uStreams(p))
    .map(p => p.replace(/^#EXTM3U[^\n]*\n+/i, "").trim())
    .filter(Boolean);

  if (!parts.length) return "#EXTM3U tvg-shift=0 m3uautoload=1\n\n";
  return `#EXTM3U tvg-shift=0 m3uautoload=1\n\n${parts.join("\n\n")}\n`;
}

/**
 * Generate combined playlist from all providers
 * If getCachedPlaylist function is passed via customConfig, it reuses fresh cached data if available.
 */
async function generateCombinedPlaylist(customConfig = {}) {
  const compositeConfig = {
    ...customConfig,
    isComposite: true,
    timeout: Math.min(customConfig.timeout || 3000, 3000),
    timResolveLimit: customConfig.timResolveLimit || 6,
  };
  const getSub = (filename, generator) => {
    if (typeof customConfig.getCachedPlaylist === "function") {
      return customConfig.getCachedPlaylist(filename, () => generator(compositeConfig));
    }
    return generator(compositeConfig);
  };

  let successCount = 0;
  const track = (label, p) =>
    p
      .then(res => {
        if (res) successCount++;
        return res;
      })
      .catch(e => {
        console.error(`${label} error in combined:`, e.message);
        return "";
      });

  const [strm, ppv, timLive, timChannels, channel2, channel3, gk, pit, cine, dam, s247, channel4, channel5, cdn] = await Promise.all([
    track("STRM", getSub("strm.m3u", generateStrmPlaylist)),
    track("PPV", getSub("ppv.m3u", generatePpvPlaylist)),
    track("Tim Live", getSub("tim.m3u", generateTimLivePlaylist)),
    track("Tim Channels", getSub("channels.m3u", generateTimChannelsPlaylist)),
    track("Channel2", getSub("channel2.m3u", generateSportsbitePlaylist)),
    track("Channel3", getSub("channel3.m3u", generateChannel3Playlist)),
    track("GK", getSub("gk.m3u", generateGkPlaylist)),
    track("Pit", getSub("pit.m3u", generatePitPlaylist)),
    track("Cine", getSub("cine.m3u", generateCinePlaylist)),
    track("DAM", getSub("dam.m3u", generateDamPlaylist)),
    track("Sports247", getSub("247.m3u", generateSports247Playlist)),
    track("Channel4", getSub("channel4.m3u", generateChannel4Playlist)),
    track("Channel5", getSub("channel5.m3u", generateChannel5Playlist)),
    track("CDN Events", getSub("cdn.m3u", generateCdnPlaylist)),
  ]);

  if (successCount === 0) {
    throw new Error("All providers failed in combined playlist");
  }

  const parts = [strm, ppv, timLive, timChannels, channel2, channel3, gk, pit, cine, dam, s247, channel4, channel5, cdn]
    .filter(p => hasM3uStreams(p))
    .map(p => (p || "").replace(/^#EXTM3U[^\n]*\n+/i, "").trim())
    .filter(Boolean);

  const epgUrl = customConfig.epgUrl || customConfig.timEpgUrl || "https://iptv-epg.org/files/epg-us.xml.gz,https://iptv-epg.org/files/epg-gb.xml.gz,https://iptv-epg.org/files/epg-nz.xml.gz,https://iptv-epg.org/files/epg-au.xml.gz,https://iptv-epg.org/files/epg-es.xml.gz,https://iptv-epg.org/files/epg-it.xml.gz,https://iptv-epg.org/files/epg-pl.xml.gz,https://iptv-epg.org/files/epg-pt.xml.gz,https://iptv-epg.org/files/epg-fr.xml.gz,https://iptv-epg.org/files/epg-de.xml.gz";
  const epgHeader = epgUrl ? `url-tvg="${epgUrl}" x-tvg-url="${epgUrl}" ` : "";

  if (!parts.length) return `#EXTM3U ${epgHeader}tvg-shift=0 m3uautoload=1\n\n`;

  return `#EXTM3U ${epgHeader}tvg-shift=0 m3uautoload=1\n\n${parts.join("\n\n")}\n`;
}

module.exports = {
  // Main Playlist Generators
  generateIPTVFile: generateStrmPlaylist,
  generateStrmPlaylist,
  generatePpvPlaylist,
  generateTimLivePlaylist,
  generateTimChannelsPlaylist,
  generateSportsbitePlaylist,
  generateChannel2Playlist: generateSportsbitePlaylist,
  generateChannel3Playlist,
  generateVidcdnPlaylist: generateChannel3Playlist,
  generateChannel4Playlist,
  generateSports247ChannelsPlaylist: generateChannel4Playlist,
  generateChannel5Playlist,
  generateCdnPlaylist,
  generateGkPlaylist,
  generatePitPlaylist,
  generateCinePlaylist,
  generateDamPlaylist,
  generateOndemandPlaylist,
  generateSports247Playlist,
  generateLiveSportsPlaylist,
  generateCombinedPlaylist,

  // Stream Fetchers
  fetchStrmStreamList,
  fetchPpvStreamList,
  fetchTimChannelsList,
  fetchSportsbiteChannels,
  fetchVidcdnChannelsList: fetchChannel3List,
  fetchChannel3List,
  fetchSports247Channels,
  fetchCdnChannelsList,
  fetchChannel5List: fetchCdnChannelsList,
  fetchCdnEventsList,
  fetchTimStreamList,
  resolveTimEventStream,
  fetchGkStreamList,
  fetchPitStreamList,
  fetchCineStreamList,
  fetchDamStreamList,
  fetchSports247Events,
  getChannelCountry,
  getVidcdnChannelCountry,
  getSports247ChannelCountry,
  getCdnChannelCountry,
};
