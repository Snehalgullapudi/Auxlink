/**
 * auxlink MV3 Background Service Worker (v4)
 * Multi-source cross-platform resolver:
 *   1. Odesli API (api.song.link + api.odesli.co fallback)
 *   2. Public metadata extractors (Spotify oEmbed + OpenGraph meta, YouTube oEmbed, Apple iTunes Lookup, live DOM hints)
 *   3. Apple iTunes Search API -> Odesli Apple Music ISRC bridge (bypasses Spotify API rate limits on Odesli
 *      and matches YouTube music videos to direct Apple Music & Spotify tracks!)
 */
importScripts('shared/song-utils.js');

const CURRENT_SCHEMA_VERSION = 3;

const DEFAULT_SETTINGS = {
  schemaVersion: CURRENT_SCHEMA_VERSION,
  enabled: true,
  chooserBaseUrl: '',
  filterNonMusicYoutube: false
};

const MAX_CACHE_ENTRIES = 100;
const MAX_HISTORY_ITEMS = 8;

let creatingOffscreenPromise = null;
let lastDedupe = { canonicalUrl: '', timestamp: 0, promise: null };
let lastUndone = { rawUrl: '', canonicalUrl: '', until: 0 };
let baselineClipboardText = null;
let baselineArmedAt = 0;

async function getSettings() {
  const data = await chrome.storage.local.get(['settings']);
  const stored = data.settings || {};

  // Migrate v1 settings (which defaulted filterNonMusicYoutube: true and could cache incomplete entries)
  if (stored.schemaVersion !== CURRENT_SCHEMA_VERSION) {
    const migrated = {
      ...DEFAULT_SETTINGS,
      ...stored,
      filterNonMusicYoutube: false,
      schemaVersion: CURRENT_SCHEMA_VERSION
    };
    await chrome.storage.local.set({ settings: migrated, songCache: {} });
    return migrated;
  }

  return { ...DEFAULT_SETTINGS, ...stored };
}

function getEffectiveChooserBaseUrl(settings) {
  const custom = ((settings && settings.chooserBaseUrl) || '').trim();
  if (custom) return custom;
  return chrome.runtime.getURL('web/index.html');
}

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL('offscreen.html');

  if (chrome.runtime.getContexts) {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl]
    });
    if (existing && existing.length > 0) return;
  } else if (chrome.offscreen && chrome.offscreen.hasDocument) {
    const hasDoc = await chrome.offscreen.hasDocument();
    if (hasDoc) return;
  }

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }

  creatingOffscreenPromise = chrome.offscreen
    .createDocument({
      url: 'offscreen.html',
      reasons: ['CLIPBOARD'],
      justification: 'Read and write universal song links on the clipboard'
    })
    .finally(() => {
      creatingOffscreenPromise = null;
    });

  await creatingOffscreenPromise;
}

async function writeClipboard(text) {
  try {
    await ensureOffscreenDocument();
    const res = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_WRITE_CLIPBOARD',
      text
    });
    return Boolean(res && res.ok);
  } catch (_) {
    return false;
  }
}

async function readClipboard() {
  try {
    await ensureOffscreenDocument();
    const res = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_READ_CLIPBOARD'
    });
    return res && res.ok && typeof res.text === 'string' ? res.text : '';
  } catch (_) {
    return '';
  }
}

async function fetchWithTimeout(url, timeoutMs = 4200, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...init, signal: controller.signal });
    return resp;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOdesli(canonicalUrl) {
  const encoded = encodeURIComponent(canonicalUrl);
  const endpoints = [
    `https://api.song.link/v1-alpha.1/links?url=${encoded}`,
    `https://api.odesli.co/v1-alpha.1/links?url=${encoded}`
  ];

  let lastErr = null;
  for (const endpoint of endpoints) {
    try {
      const response = await fetchWithTimeout(endpoint, 2400);
      if (response.ok) {
        return await response.json();
      }
      if (response.status >= 400 && response.status < 500) {
        throw new Error(`Odesli HTTP ${response.status}`);
      }
      lastErr = new Error(`Odesli HTTP ${response.status}`);
    } catch (err) {
      lastErr = err;
      if (err && /HTTP 4\d\d/.test(String(err.message))) {
        break;
      }
    }
  }
  throw lastErr || new Error('Odesli lookup failed');
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * Extract exact { title, artist, thumbnail } for a Spotify track using Spotify's
 * public oEmbed endpoint + public track page OpenGraph meta tags (zero API key needed).
 */
async function fetchSpotifyTrackMetadata(trackId) {
  const trackUrl = `https://open.spotify.com/track/${trackId}`;
  const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(trackUrl)}`;

  let title = '';
  let artist = '';
  let thumbnail = '';

  const [oembedRes, pageRes] = await Promise.allSettled([
    fetchWithTimeout(oembedUrl, 3500).then((r) => (r.ok ? r.json() : null)),
    fetchWithTimeout(trackUrl, 3500).then((r) => (r.ok ? r.text() : ''))
  ]);

  if (oembedRes.status === 'fulfilled' && oembedRes.value) {
    const data = oembedRes.value;
    if (data.thumbnail_url) thumbnail = data.thumbnail_url;
    if (data.title) {
      const byMatch = data.title.match(/^(.+?)\s+-\s+song(?:\s+and\s+lyrics)?\s+by\s+(.+)$/i);
      if (byMatch) {
        title = byMatch[1].trim();
        artist = byMatch[2].trim();
      } else {
        title = data.title.trim();
      }
    }
  }

  if (pageRes.status === 'fulfilled' && pageRes.value) {
    const headHtml = pageRes.value.slice(0, 45000);

    const ogTitleMatch =
      headHtml.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i) ||
      headHtml.match(/<meta\s+content=["']([^"']+)["']\s+property=["']og:title["']/i);
    if (ogTitleMatch && ogTitleMatch[1]) {
      title = decodeHtmlEntities(ogTitleMatch[1]).trim();
    }

    const titleTagMatch = headHtml.match(/<title>([^<]+)<\/title>/i);
    if (titleTagMatch && titleTagMatch[1]) {
      const pageTitle = decodeHtmlEntities(titleTagMatch[1]).trim();
      const byMatch = pageTitle.match(/^(.+?)\s+-\s+song(?:\s+and\s+lyrics)?\s+by\s+(.+?)\s*\|\s*Spotify$/i);
      if (byMatch) {
        if (!title) title = byMatch[1].trim();
        if (!artist) artist = byMatch[2].trim();
      }
    }

    if (!artist) {
      const ogDescMatch =
        headHtml.match(/<meta\s+property=["']og:description["']\s+content=["']([^"']+)["']/i) ||
        headHtml.match(/<meta\s+content=["']([^"']+)["']\s+property=["']og:description["']/i);
      if (ogDescMatch && ogDescMatch[1]) {
        let desc = decodeHtmlEntities(ogDescMatch[1]).trim();
        desc = desc.replace(/^Listen to .+ on Spotify\.\s*/i, '');
        const parts = desc.split(/\s*·\s*/);
        if (parts.length >= 2 && parts[0]) {
          artist = parts[0].trim();
        }
      }
    }

    if (!thumbnail) {
      const ogImgMatch =
        headHtml.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i) ||
        headHtml.match(/<meta\s+content=["']([^"']+)["']\s+property=["']og:image["']/i);
      if (ogImgMatch && ogImgMatch[1]) {
        thumbnail = decodeHtmlEntities(ogImgMatch[1]).trim();
      }
    }
  }

  return { title, artist, thumbnail };
}

/**
 * Clean YouTube video title & channel name into song title + artist hints.
 */
function cleanYoutubeTrackInfo(rawTitle, rawAuthor) {
  let cleanedTitle = (rawTitle || '')
    .replace(/\s*[\(\[](?:official\s*)?(?:music\s*)?(?:hd\s*|4k\s*|hq\s*)?(?:video|audio|lyric(?:s)?(?:\s*video)?|visualizer|mv|m\/v|live|full\s*song|full\s*video|vertical\s*video)[\)\]]/gi, '')
    .replace(/\s*\|\s*(?:official|lyrics|full\s*video).*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  let cleanedAuthor = (rawAuthor || '')
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/Official$/i, '')
    .trim();

  if (/VEVO$/i.test(cleanedAuthor)) {
    cleanedAuthor = cleanedAuthor
      .replace(/VEVO$/i, '')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .trim();
  }

  let artist = cleanedAuthor;
  let title = cleanedTitle;

  // Many music videos format title as "Artist - Song Title"
  const dashSplit = cleanedTitle.match(/^([^—–-]{2,45})\s+[—–-]\s+(.{2,90})$/);
  if (dashSplit) {
    artist = dashSplit[1].trim();
    title = dashSplit[2]
      .replace(/^["'“”](.+)["'“”]$/, '$1')
      .trim();
  }

  return {
    title: title || rawTitle || '',
    artist: artist || rawAuthor || '',
    searchLine: [title, artist].filter(Boolean).join(' ').trim()
  };
}

async function fetchYoutubeMetadata(videoId) {
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`;

  try {
    const resp = await fetchWithTimeout(oembedUrl, 3500);
    if (!resp.ok) return null;
    const data = await resp.json();
    const cleaned = cleanYoutubeTrackInfo(data.title || '', data.author_name || '');
    return {
      ...cleaned,
      rawTitle: data.title || '',
      rawAuthor: data.author_name || '',
      thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
    };
  } catch (_) {
    return null;
  }
}

function normalizeForMatch(str) {
  return (str || '')
    .toLowerCase()
    .replace(/[\(\[][^)\]]*(?:feat|ft|extended|remaster|version|edit|mix|live|explicit|clean|deluxe|from)[^)\]]*[\)\]]/gi, ' ')
    .replace(/\b(?:feat|ft)\.?\s+.+$/i, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenOverlapScore(a, b) {
  const normA = normalizeForMatch(a);
  const normB = normalizeForMatch(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  if (normA.includes(normB) || normB.includes(normA)) return 0.88;

  const wordsA = normA.split(' ').filter((w) => w.length > 1);
  const wordsB = new Set(normB.split(' ').filter((w) => w.length > 1));
  if (wordsA.length === 0 || wordsB.size === 0) return 0;

  let hits = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) hits++;
  }
  return hits / Math.max(1, Math.min(wordsA.length, wordsB.size));
}

/**
 * Search Apple's free public iTunes Search API for a song by title + artist.
 * Returns { appleMusicPath, appleMusicUrl, trackName, artistName, artworkUrl } or null.
 */
async function searchItunesForTrack(title, artist) {
  const cleanTitle = (title || '')
    .replace(/\s*-\s*Extended Version/i, '')
    .replace(/\s*-\s*Remastered.*$/i, '')
    .trim();
  const query = [cleanTitle || title, artist].filter(Boolean).join(' ').trim();
  if (!query) return null;

  try {
    const endpoint = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=song&limit=8`;
    const resp = await fetchWithTimeout(endpoint, 3800);
    if (!resp.ok) return null;
    const data = await resp.json();
    const results = Array.isArray(data && data.results) ? data.results : [];
    if (results.length === 0) return null;

    let best = null;
    let bestScore = 0;

    const wantsVariant = /\b(remix|live|instrumental|karaoke|acoustic|sped up|slowed|cover)\b/i.test(title || '');

    for (const item of results) {
      if (!item || !item.trackViewUrl || !item.trackName) continue;
      const tScore = tokenOverlapScore(cleanTitle || title, item.trackName);
      const aScore = artist ? tokenOverlapScore(artist, item.artistName || '') : 0.5;

      if (tScore < 0.45) continue;
      let total = artist ? tScore * 0.65 + aScore * 0.35 : tScore;

      // Prefer original studio version unless source title explicitly asked for a remix/live/instrumental
      if (
        !wantsVariant &&
        /\b(remix|live|instrumental|karaoke|acoustic|sped up|slowed|cover)\b/i.test(item.trackName)
      ) {
        total -= 0.25;
      }
      // Bonus for exact case-insensitive title match
      if (item.trackName.trim().toLowerCase() === (cleanTitle || title).trim().toLowerCase()) {
        total += 0.08;
      }

      if (total > bestScore) {
        bestScore = total;
        best = item;
      }
    }

    if (!best || bestScore < 0.52) return null;

    const parsedAm = self.SongUtils.parseSongUrl(best.trackViewUrl);
    if (!parsedAm || parsedAm.platform !== 'appleMusic') return null;

    const artworkUrl = best.artworkUrl100
      ? best.artworkUrl100.replace('100x100bb', '300x300bb')
      : '';

    return {
      appleMusicPath: parsedAm.id,
      appleMusicUrl: parsedAm.canonicalUrl,
      trackName: best.trackName,
      artistName: best.artistName || '',
      artworkUrl
    };
  } catch (_) {
    return null;
  }
}

/**
 * Direct zero-key YouTube & YouTube Music videoId resolver via YouTube public search HTML.
 */
async function searchYoutubeForVideoId(title, artist) {
  const cleanTitle = (title || '')
    .replace(/\s*-\s*Extended Version/i, '')
    .replace(/\s*-\s*Remastered.*$/i, '')
    .trim();
  const query = [cleanTitle || title, artist, 'official audio'].filter(Boolean).join(' ').trim();
  if (!query) return '';

  try {
    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
    const resp = await fetchWithTimeout(url, 3200);
    if (!resp.ok) return '';
    const html = await resp.text();
    const rendererMatch = html.match(/"videoRenderer":\{"videoId":"([A-Za-z0-9_-]{11})"/);
    if (rendererMatch && rendererMatch[1]) return rendererMatch[1];
    const anyMatch = html.match(/"videoId":"([A-Za-z0-9_-]{11})"/);
    return anyMatch ? anyMatch[1] : '';
  } catch (_) {
    return '';
  }
}

/**
 * Direct zero-key Spotify trackId resolver via MusicBrainz official public JSON API
 * (queries recording + url-rels, verified via Spotify oEmbed). Falls back gracefully to ''
 * so Spotify uses clean Title + Artist search when a recording has no linked Spotify URL in MusicBrainz.
 */
async function searchSpotifyForTrackId(title, artist) {
  const cleanTitle = (title || '')
    .replace(/\s*[\(\[][^)\]]*(?:official|video|audio|lyrics|visualizer|hd|4k)[^)\]]*[\)\]]/gi, '')
    .replace(/\s*-\s*Remastered.*$/i, '')
    .trim();
  if (!cleanTitle) return '';

  const lucene = artist
    ? `recording:"${cleanTitle.replace(/"/g, '')}" AND artist:"${artist.replace(/"/g, '')}"`
    : `recording:"${cleanTitle.replace(/"/g, '')}"`;

  try {
    const searchResp = await fetchWithTimeout(
      `https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(lucene)}&fmt=json&limit=4`,
      2600,
      { headers: { Accept: 'application/json' } }
    );
    if (!searchResp.ok) return '';
    const searchData = await searchResp.json();
    const recordings = Array.isArray(searchData && searchData.recordings) ? searchData.recordings : [];

    for (const rec of recordings.slice(0, 2)) {
      if (!rec || !rec.id) continue;
      const relResp = await fetchWithTimeout(
        `https://musicbrainz.org/ws/2/recording/${rec.id}?inc=url-rels&fmt=json`,
        2200,
        { headers: { Accept: 'application/json' } }
      );
      if (!relResp.ok) continue;
      const relText = await relResp.text();
      const spMatch = relText.match(/open\.spotify\.com\/(?:intl-[a-z0-9-]+\/)?track\/([A-Za-z0-9]{22})/i);
      if (spMatch && spMatch[1]) {
        return spMatch[1];
      }
    }
  } catch (_) {}

  return '';
}

async function lookupAppleMusicMetadata(appleMusicPath) {
  if (!appleMusicPath) return null;
  const iMatch = appleMusicPath.match(/[?&]i=(\d+)/);
  const lastIdMatch = appleMusicPath.match(/\/(\d+)(?:\?|$)/);
  const trackNumericId = (iMatch && iMatch[1]) || (lastIdMatch && lastIdMatch[1]);
  if (!trackNumericId) return null;

  try {
    const resp = await fetchWithTimeout(`https://itunes.apple.com/lookup?id=${trackNumericId}`, 3500);
    if (!resp.ok) return null;
    const data = await resp.json();
    const results = Array.isArray(data && data.results) ? data.results : [];
    const track = results.find((r) => r.wrapperType === 'track') || results[0];
    if (!track) return null;

    return {
      title: track.trackName || track.collectionName || '',
      artist: track.artistName || '',
      thumbnail: track.artworkUrl100 ? track.artworkUrl100.replace('100x100bb', '300x300bb') : ''
    };
  } catch (_) {
    return null;
  }
}

function mergePayloads(base, extra) {
  if (!extra) return base;
  const out = { ...base };
  for (const key of ['sp', 'ym', 'am', 'yt', 't', 'a', 'i', 'src']) {
    if (!out[key] && extra[key]) {
      out[key] = extra[key];
    }
  }
  return out;
}

async function getCachedPayload(canonicalUrl) {
  const { songCache = {} } = await chrome.storage.local.get(['songCache']);
  return songCache[canonicalUrl] || null;
}

async function setCachedPayload(canonicalUrl, entry) {
  const { songCache = {} } = await chrome.storage.local.get(['songCache']);
  songCache[canonicalUrl] = { ...entry, cachedAt: Date.now() };

  const keys = Object.keys(songCache);
  if (keys.length > MAX_CACHE_ENTRIES) {
    keys
      .sort((a, b) => (songCache[a].cachedAt || 0) - (songCache[b].cachedAt || 0))
      .slice(0, keys.length - MAX_CACHE_ENTRIES)
      .forEach((k) => delete songCache[k]);
  }

  await chrome.storage.local.set({ songCache });
}

async function recordRecentLink(item) {
  const { recentLinks = [] } = await chrome.storage.local.get(['recentLinks']);
  const filtered = recentLinks.filter((entry) => entry.canonicalUrl !== item.canonicalUrl);
  const updated = [item, ...filtered].slice(0, MAX_HISTORY_ITEMS);
  await chrome.storage.local.set({ recentLinks: updated });
}

/**
 * Full multi-stage song resolution across Spotify, YouTube Music, Apple Music, and YouTube.
 */
async function resolveSongPayload(parsed, settings, options = {}) {
  const cached = await getCachedPayload(parsed.canonicalUrl);
  if (cached && !cached.isFallbackOnly && cached.payload && cached.payload.t) {
    return cached;
  }

  let payload = self.SongUtils.buildFallbackPayload(parsed) || { src: parsed.platform };
  let isConfirmedMusic = parsed.platform !== 'youtube';

  // Apply immediate live DOM hint if available
  if (options.domHint) {
    if (options.domHint.title && !payload.t) payload.t = options.domHint.title.slice(0, 120);
    if (options.domHint.artist && !payload.a) payload.a = options.domHint.artist.slice(0, 100);
  }

  // Resolve metadata + all 4 core platforms (Spotify, Apple Music, YouTube Music, YouTube) in parallel!
  if (parsed.platform === 'spotify') {
    const spMeta = await fetchSpotifyTrackMetadata(parsed.id);
    if (spMeta) {
      if (spMeta.title) payload.t = spMeta.title.slice(0, 120);
      if (spMeta.artist) payload.a = spMeta.artist.slice(0, 100);
      if (!payload.i && spMeta.thumbnail) {
        payload.i = self.SongUtils.compressThumbnail(spMeta.thumbnail);
      }
    }

    if (payload.t) {
      const [itunesMatch, ytVideoId] = await Promise.all([
        !payload.am ? searchItunesForTrack(payload.t, payload.a) : Promise.resolve(null),
        !payload.yt ? searchYoutubeForVideoId(payload.t, payload.a) : Promise.resolve('')
      ]);

      if (itunesMatch) {
        if (!payload.am) payload.am = itunesMatch.appleMusicPath;
        if (!payload.a && itunesMatch.artistName) payload.a = itunesMatch.artistName.slice(0, 100);
        if (!payload.i && itunesMatch.artworkUrl) {
          payload.i = self.SongUtils.compressThumbnail(itunesMatch.artworkUrl);
        }
      }
      if (ytVideoId) {
        payload.yt = ytVideoId;
        payload.ym = ytVideoId;
      }
    }
  } else if (parsed.platform === 'youtube' || parsed.platform === 'youtubeMusic') {
    const ytMeta = await fetchYoutubeMetadata(parsed.id);
    if (ytMeta) {
      payload.t = ytMeta.title.slice(0, 120);
      payload.a = ytMeta.artist.slice(0, 100);
      if (!payload.i && ytMeta.thumbnail) {
        payload.i = self.SongUtils.compressThumbnail(ytMeta.thumbnail);
      }
    }

    if (payload.t) {
      const [itunesMatch, spTrackId] = await Promise.all([
        !payload.am ? searchItunesForTrack(payload.t, payload.a) : Promise.resolve(null),
        !payload.sp ? searchSpotifyForTrackId(payload.t, payload.a) : Promise.resolve('')
      ]);

      if (itunesMatch) {
        isConfirmedMusic = true;
        payload.am = itunesMatch.appleMusicPath;
        payload.t = itunesMatch.trackName.slice(0, 120);
        if (itunesMatch.artistName) payload.a = itunesMatch.artistName.slice(0, 100);
      }
      if (spTrackId) {
        isConfirmedMusic = true;
        payload.sp = spTrackId;
      } else if (itunesMatch && !payload.sp) {
        // Retry Spotify discovery with canonical iTunes trackName + artistName if YouTube title was noisy
        const retrySp = await searchSpotifyForTrackId(itunesMatch.trackName, itunesMatch.artistName);
        if (retrySp) payload.sp = retrySp;
      }
    }
  } else if (parsed.platform === 'appleMusic') {
    const amMeta = await lookupAppleMusicMetadata(parsed.id);
    if (amMeta) {
      if (amMeta.title) payload.t = amMeta.title.slice(0, 120);
      if (amMeta.artist) payload.a = amMeta.artist.slice(0, 100);
      if (!payload.i && amMeta.thumbnail) {
        payload.i = self.SongUtils.compressThumbnail(amMeta.thumbnail);
      }
    }

    if (payload.t) {
      const [spTrackId, ytVideoId] = await Promise.all([
        !payload.sp ? searchSpotifyForTrackId(payload.t, payload.a) : Promise.resolve(''),
        !payload.yt ? searchYoutubeForVideoId(payload.t, payload.a) : Promise.resolve('')
      ]);

      if (spTrackId) payload.sp = spTrackId;
      if (ytVideoId) {
        payload.yt = ytVideoId;
        payload.ym = ytVideoId;
      }
    }
  }

  // Keep YT & YT Music synced when one is present
  if (payload.yt && !payload.ym) payload.ym = payload.yt;
  if (payload.ym && !payload.yt) payload.yt = payload.ym;

  const resolved = {
    payload,
    isConfirmedMusic,
    isFallbackOnly: !payload.t
  };

  if (payload.t) {
    await setCachedPayload(parsed.canonicalUrl, resolved);
  }

  return resolved;
}

async function resolveAndCopySongUrl(rawUrl, options = {}) {
  const settings = await getSettings();
  if (!options.force && !settings.enabled) {
    return { ok: false, skipped: true, reason: 'disabled' };
  }

  const baseUrl = getEffectiveChooserBaseUrl(settings);
  const parsed = self.SongUtils.parseSongUrl(rawUrl, baseUrl);
  if (!parsed) {
    return { ok: false, skipped: true, reason: 'not-a-song-url' };
  }

  const now = Date.now();

  if (
    !options.force &&
    now < lastUndone.until &&
    (rawUrl === lastUndone.rawUrl || parsed.canonicalUrl === lastUndone.canonicalUrl)
  ) {
    return { ok: false, skipped: true, reason: 'undone' };
  }

  if (
    !options.force &&
    lastDedupe.canonicalUrl === parsed.canonicalUrl &&
    now - lastDedupe.timestamp < 1400 &&
    lastDedupe.promise
  ) {
    return lastDedupe.promise;
  }

  const workPromise = (async () => {
    const resolved = await resolveSongPayload(parsed, settings, options);
    if (resolved.skipped) {
      return { ok: false, skipped: true, reason: resolved.reason };
    }

    if (
      parsed.platform === 'youtube' &&
      settings.filterNonMusicYoutube &&
      !options.force &&
      !resolved.isConfirmedMusic
    ) {
      return { ok: false, skipped: true, reason: 'non-music-youtube' };
    }

    const universalUrl = self.SongUtils.buildUniversalUrl(baseUrl, resolved.payload);
    await writeClipboard(universalUrl);

    const title = resolved.payload.t || 'Shared Song';
    const artist = resolved.payload.a || '';
    const label = artist ? `${title} — ${artist}` : title;

    await recordRecentLink({
      canonicalUrl: parsed.canonicalUrl,
      originalUrl: parsed.originalUrl,
      universalUrl,
      title,
      artist,
      thumbnailUrl: self.SongUtils.expandThumbnail(resolved.payload.i || ''),
      sourcePlatform: parsed.platform,
      timestamp: Date.now()
    });

    return {
      ok: true,
      universalUrl,
      originalUrl: parsed.originalUrl,
      payload: resolved.payload,
      title,
      artist,
      label,
      sourcePlatform: parsed.platform
    };
  })();

  lastDedupe = {
    canonicalUrl: parsed.canonicalUrl,
    timestamp: now,
    promise: workPromise
  };

  return workPromise;
}

async function injectIntoExistingTabs() {
  if (!chrome.scripting) return;
  try {
    const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
    for (const tab of tabs) {
      if (!tab.id) continue;
      chrome.scripting
        .executeScript({
          target: { tabId: tab.id },
          files: ['clipboard-hook.js'],
          world: 'MAIN'
        })
        .catch(() => {});

      chrome.scripting
        .executeScript({
          target: { tabId: tab.id },
          files: ['shared/song-utils.js', 'content.js'],
          world: 'ISOLATED'
        })
        .catch(() => {});
    }
  } catch (_) {}
}

function setupContextMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'unison-copy-universal-song-link',
      title: 'Copy Universal Song Link',
      contexts: ['link', 'page']
    });
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  setupContextMenu();
  await getSettings(); // runs v2 migration & clears stale v1 cache
  await injectIntoExistingTabs();
});

chrome.runtime.onStartup.addListener(() => {
  setupContextMenu();
  getSettings();
  injectIntoExistingTabs();
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'unison-copy-universal-song-link') return;
  const targetUrl = info.linkUrl || info.pageUrl || (tab && tab.url) || '';
  if (!targetUrl) return;

  const result = await resolveAndCopySongUrl(targetUrl, { force: true });
  if (tab && tab.id) {
    try {
      await chrome.tabs.sendMessage(tab.id, {
        type: 'SHOW_UNISON_TOAST',
        payload: result.ok
          ? {
              state: 'success',
              title: 'Universal link copied',
              subtitle: result.label,
              universalUrl: result.universalUrl,
              originalUrl: targetUrl
            }
          : {
              state: 'info',
              title: 'Unsupported link',
              subtitle: 'Works with Spotify, YT Music, Apple Music, and YouTube tracks'
            }
      });
    } catch (_) {}
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'copy-current-song') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url) return;

  const result = await resolveAndCopySongUrl(tab.url, { force: true });
  if (tab.id) {
    try {
      await chrome.tabs.sendMessage(tab.id, {
        type: 'SHOW_UNISON_TOAST',
        payload: result.ok
          ? {
              state: 'success',
              title: 'Universal link copied',
              subtitle: result.label,
              universalUrl: result.universalUrl,
              originalUrl: tab.url
            }
          : {
              state: 'info',
              title: 'No track found on this tab',
              subtitle: 'Open a track on Spotify, YT Music, Apple Music, or YouTube'
            }
      });
    } catch (_) {}
  }
});

async function checkArmedClipboardChange(domHint = null, notifyTabId = null) {
  if (!baselineArmedAt || Date.now() - baselineArmedAt > 30000) {
    return { ok: false, skipped: true };
  }
  const settings = await getSettings();
  if (!settings.enabled) {
    return { ok: false, skipped: true };
  }
  const clipText = await readClipboard();
  if (!clipText || clipText === baselineClipboardText) {
    return { ok: false, skipped: true };
  }
  baselineClipboardText = clipText;
  baselineArmedAt = 0;

  const baseUrl = getEffectiveChooserBaseUrl(settings);
  const parsed = self.SongUtils.parseSongUrl(clipText, baseUrl);
  if (!parsed) {
    return { ok: false, skipped: true };
  }
  const res = await resolveAndCopySongUrl(clipText, {
    force: false,
    domHint
  });
  if (res && res.universalUrl) {
    baselineClipboardText = res.universalUrl;
    if (notifyTabId) {
      try {
        await chrome.tabs.sendMessage(notifyTabId, {
          type: 'SHOW_UNISON_TOAST',
          payload: {
            state: 'success',
            title: 'Universal link copied',
            subtitle: res.label,
            universalUrl: res.universalUrl,
            originalUrl: clipText
          }
        });
      } catch (_) {}
    }
  }
  return res;
}

// Catch URL-bar Ctrl+C when the user immediately opens a New Tab, switches tabs, or Alt+Tabs to another app!
chrome.tabs.onActivated.addListener((activeInfo) => {
  checkArmedClipboardChange(null, activeInfo && activeInfo.tabId);
});

chrome.tabs.onCreated.addListener((tab) => {
  checkArmedClipboardChange(null, tab && tab.id);
});

chrome.windows.onFocusChanged.addListener(() => {
  checkArmedClipboardChange(null, null);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target === 'offscreen') return false;

  if (message.type === 'CONVERT_SONG_URL') {
    resolveAndCopySongUrl(message.rawUrl, {
      force: Boolean(message.force),
      domHint: message.domHint || null
    })
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'SNAPSHOT_CLIPBOARD_BASELINE') {
    (async () => {
      baselineClipboardText = await readClipboard();
      baselineArmedAt = Date.now();
      sendResponse({ ok: true });
    })().catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message.type === 'CHECK_IF_CLIPBOARD_CHANGED_TO_SONG') {
    checkArmedClipboardChange(message.domHint || null, null)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'CHECK_CLIPBOARD_FOR_SONG') {
    (async () => {
      const settings = await getSettings();
      if (!settings.enabled) {
        sendResponse({ ok: false, skipped: true });
        return;
      }
      const clipText = await readClipboard();
      if (!clipText) {
        sendResponse({ ok: false, skipped: true });
        return;
      }
      const baseUrl = getEffectiveChooserBaseUrl(settings);
      const parsed = self.SongUtils.parseSongUrl(clipText, baseUrl);
      if (!parsed) {
        sendResponse({ ok: false, skipped: true });
        return;
      }
      const res = await resolveAndCopySongUrl(clipText, {
        force: false,
        domHint: message.domHint || null
      });
      sendResponse(res);
    })().catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'RESOLVE_PAYLOAD_ONLY') {
    (async () => {
      const settings = await getSettings();
      const parsed = self.SongUtils.parseSongUrl(message.rawUrl);
      if (!parsed) {
        sendResponse({ ok: false });
        return;
      }
      const resolved = await resolveSongPayload(parsed, settings, { force: true });
      sendResponse({
        ok: Boolean(resolved && resolved.payload),
        payload: resolved ? resolved.payload : null
      });
    })().catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'RESTORE_RAW_CLIPBOARD') {
    const rawText = message.text || '';
    const parsed = self.SongUtils.parseSongUrl(rawText);
    lastUndone = {
      rawUrl: rawText,
      canonicalUrl: parsed ? parsed.canonicalUrl : '',
      until: Date.now() + 6000
    };
    writeClipboard(rawText)
      .then((ok) => sendResponse({ ok }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'REBUILD_RECENT_URLS') {
    (async () => {
      const settings = await getSettings();
      const baseUrl = getEffectiveChooserBaseUrl(settings);
      const { recentLinks = [], songCache = {} } = await chrome.storage.local.get(['recentLinks', 'songCache']);
      const updated = recentLinks.map((item) => {
        const cached = songCache[item.canonicalUrl];
        if (cached && cached.payload) {
          return {
            ...item,
            universalUrl: self.SongUtils.buildUniversalUrl(baseUrl, cached.payload)
          };
        }
        return item;
      });
      await chrome.storage.local.set({ recentLinks: updated });
      sendResponse({ ok: true, recentLinks: updated });
    })();
    return true;
  }

  return false;
});
