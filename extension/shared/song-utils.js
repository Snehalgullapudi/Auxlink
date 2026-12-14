/**
 * auxlink — Shared Song URL Parser, Compact Payload Codec & Deep-Link Builder
 * Works across MV3 Service Worker (importScripts), Content Scripts, Popup,
 * Standalone Web Chooser Page, and Node.js test environments.
 */
(function (root) {
  'use strict';

  const CORE_PLATFORMS = ['spotify', 'youtubeMusic', 'appleMusic', 'youtube'];

  function compressThumbnail(url) {
    if (!url || typeof url !== 'string') return '';
    const spMatch = url.match(/^https?:\/\/(?:i\.scdn\.co|image-cdn-[a-z0-9-]+\.spotifycdn\.com)\/image\/([A-Za-z0-9]+)$/i);
    if (spMatch) return '~s:' + spMatch[1];

    const ytMatch = url.match(/^https?:\/\/i\.ytimg\.com\/vi\/([A-Za-z0-9_-]{11})\/([a-z0-9]+)\.jpg$/i);
    if (ytMatch) return '~y:' + ytMatch[1] + ':' + ytMatch[2];

    return url;
  }

  function expandThumbnail(token) {
    if (!token || typeof token !== 'string') return '';
    if (token.startsWith('~s:')) {
      return 'https://i.scdn.co/image/' + token.slice(3);
    }
    if (token.startsWith('~y:')) {
      const parts = token.slice(3).split(':');
      const id = parts[0] || '';
      const quality = parts[1] || 'hqdefault';
      return id ? `https://i.ytimg.com/vi/${id}/${quality}.jpg` : '';
    }
    if (/^https?:\/\//i.test(token)) return token;
    return '';
  }

  function base64UrlEncode(str) {
    const bytes = new TextEncoder().encode(str);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    const b64 = btoa(binary);
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function base64UrlDecode(token) {
    let b64 = token.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) {
      b64 += '=';
    }
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  }

  /**
   * Extract candidate URL/URI from copied text.
   * Accepts a clean URL/URI or share text containing a supported music URL (<= 500 chars).
   */
  function extractCandidateUrl(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;
    const trimmed = rawText.trim();
    if (!trimmed || trimmed.length > 500) return null;

    const spotifyUriMatch = trimmed.match(/spotify:track:([A-Za-z0-9]{22})/);
    if (spotifyUriMatch) {
      return `spotify:track:${spotifyUriMatch[1]}`;
    }

    if (/^https?:\/\/\S+$/i.test(trimmed)) {
      return trimmed;
    }

    const urls = trimmed.match(/https?:\/\/[^\s<>")]+/gi);
    if (urls && urls.length >= 1) {
      for (const u of urls) {
        if (/(spotify\.com|music\.youtube\.com|music\.apple\.com|youtube\.com|youtu\.be)/i.test(u)) {
          return u;
        }
      }
    }

    return null;
  }

  /**
   * Parse a candidate string and check if it is a song URL from one of the 4 core platforms:
   * Spotify, YouTube Music, Apple Music, or YouTube.
   */
  function parseSongUrl(rawInput, chooserBaseUrl) {
    const candidate = extractCandidateUrl(rawInput);
    if (!candidate) return null;

    if (chooserBaseUrl && candidate.startsWith(chooserBaseUrl.replace(/\/+$/, ''))) {
      return null;
    }
    if (/[?&]d=[A-Za-z0-9_-]{12,}/.test(candidate)) {
      return null;
    }

    // 1. Spotify URI: spotify:track:<22-char-id>
    const spUri = candidate.match(/^spotify:track:([A-Za-z0-9]{22})$/);
    if (spUri) {
      return {
        platform: 'spotify',
        id: spUri[1],
        canonicalUrl: `https://open.spotify.com/track/${spUri[1]}`,
        originalUrl: candidate
      };
    }

    let urlObj;
    try {
      urlObj = new URL(candidate);
    } catch (_) {
      return null;
    }

    const host = urlObj.hostname.toLowerCase();
    const path = urlObj.pathname;

    // 2. Spotify Web URL: https://open.spotify.com/(intl-xx/)?track/<id>
    if (host.endsWith('spotify.com')) {
      const spMatch = path.match(/\/track\/([A-Za-z0-9]{22})(?:\/|$)/i);
      if (spMatch) {
        return {
          platform: 'spotify',
          id: spMatch[1],
          canonicalUrl: `https://open.spotify.com/track/${spMatch[1]}`,
          originalUrl: candidate
        };
      }
      return null;
    }

    // 3. YouTube Music: https://music.youtube.com/watch?v=<11-char-id>
    if (host === 'music.youtube.com') {
      const v = urlObj.searchParams.get('v');
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) {
        return {
          platform: 'youtubeMusic',
          id: v,
          canonicalUrl: `https://music.youtube.com/watch?v=${v}`,
          originalUrl: candidate
        };
      }
      return null;
    }

    // 4. Apple Music:
    //    - /us/album/slug/1499378108?i=1499378607
    //    - /us/album/single-slug/1635014238 (Single without ?i=)
    //    - /us/song/slug/1499378607
    if (host === 'music.apple.com' || host === 'geo.music.apple.com' || host === 'itunes.apple.com') {
      const albumSongId = urlObj.searchParams.get('i');
      const albumMatch = path.match(/^\/([a-z]{2,3})\/album\/(?:([^/]+)\/)?(?:id)?(\d+)\/?$/i);
      if (albumMatch) {
        const country = albumMatch[1].toLowerCase();
        const slug = albumMatch[2] || '_';
        const albumId = albumMatch[3];
        const queryPart = albumSongId && /^\d+$/.test(albumSongId) ? `?i=${albumSongId}` : '';
        const compactPath = `${country}/album/${slug}/${albumId}${queryPart}`;
        return {
          platform: 'appleMusic',
          id: compactPath,
          slugHint: slug !== '_' ? slug.replace(/-/g, ' ') : '',
          canonicalUrl: `https://music.apple.com/${compactPath}`,
          originalUrl: candidate
        };
      }

      const songMatch = path.match(/^\/([a-z]{2,3})\/song\/(?:([^/]+)\/)?(?:id)?(\d+)\/?$/i);
      if (songMatch) {
        const country = songMatch[1].toLowerCase();
        const slug = songMatch[2] || '_';
        const songId = songMatch[3];
        const compactPath = `${country}/song/${slug}/${songId}`;
        return {
          platform: 'appleMusic',
          id: compactPath,
          slugHint: slug !== '_' ? slug.replace(/-/g, ' ') : '',
          canonicalUrl: `https://music.apple.com/${compactPath}`,
          originalUrl: candidate
        };
      }
      return null;
    }

    // 5. YouTube: https://www.youtube.com/watch?v=<id>, /shorts/<id>, or https://youtu.be/<id>
    if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com') {
      if (path === '/watch') {
        const v = urlObj.searchParams.get('v');
        if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) {
          return {
            platform: 'youtube',
            id: v,
            canonicalUrl: `https://www.youtube.com/watch?v=${v}`,
            originalUrl: candidate
          };
        }
      }
      const shortsOrLiveMatch = path.match(/^\/(?:shorts|live)\/([A-Za-z0-9_-]{11})(?:\/|$)/);
      if (shortsOrLiveMatch) {
        return {
          platform: 'youtube',
          id: shortsOrLiveMatch[1],
          canonicalUrl: `https://www.youtube.com/watch?v=${shortsOrLiveMatch[1]}`,
          originalUrl: candidate
        };
      }
      return null;
    }

    if (host === 'youtu.be') {
      const ytShort = path.match(/^\/([A-Za-z0-9_-]{11})\/?$/);
      if (ytShort) {
        return {
          platform: 'youtube',
          id: ytShort[1],
          canonicalUrl: `https://www.youtube.com/watch?v=${ytShort[1]}`,
          originalUrl: candidate
        };
      }
      return null;
    }

    return null;
  }

  function buildFallbackPayload(parsed) {
    if (!parsed) return null;
    const payload = { src: parsed.platform };
    if (parsed.slugHint) {
      payload.t = parsed.slugHint
        .split(' ')
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
    }
    if (parsed.platform === 'spotify') payload.sp = parsed.id;
    if (parsed.platform === 'youtubeMusic') {
      payload.ym = parsed.id;
      payload.yt = parsed.id;
      payload.i = compressThumbnail(`https://i.ytimg.com/vi/${parsed.id}/hqdefault.jpg`);
    }
    if (parsed.platform === 'appleMusic') payload.am = parsed.id;
    if (parsed.platform === 'youtube') {
      payload.yt = parsed.id;
      payload.ym = parsed.id;
      payload.i = compressThumbnail(`https://i.ytimg.com/vi/${parsed.id}/hqdefault.jpg`);
    }
    return payload;
  }

  function buildPayloadFromOdesli(apiData, parsedSource) {
    const links = (apiData && apiData.linksByPlatform) || {};
    const entities = (apiData && apiData.entitiesByUniqueId) || {};

    const payload = {
      src: parsedSource ? parsedSource.platform : undefined
    };

    if (links.spotify && links.spotify.url) {
      const sp = parseSongUrl(links.spotify.url);
      if (sp && sp.platform === 'spotify') payload.sp = sp.id;
    }
    if (links.youtubeMusic && links.youtubeMusic.url) {
      const ym = parseSongUrl(links.youtubeMusic.url);
      if (ym) payload.ym = ym.id;
    }
    if (links.appleMusic && links.appleMusic.url) {
      const am = parseSongUrl(links.appleMusic.url);
      if (am && am.platform === 'appleMusic') payload.am = am.id;
    }
    if (links.youtube && links.youtube.url) {
      const yt = parseSongUrl(links.youtube.url);
      if (yt) payload.yt = yt.id;
    }

    // If YT exists but YT Music wasn't separately listed, YT video ID also plays in YT Music
    if (payload.yt && !payload.ym) payload.ym = payload.yt;
    if (payload.ym && !payload.yt) payload.yt = payload.ym;

    if (parsedSource) {
      if (parsedSource.platform === 'spotify' && !payload.sp) payload.sp = parsedSource.id;
      if (parsedSource.platform === 'youtubeMusic' && !payload.ym) payload.ym = parsedSource.id;
      if (parsedSource.platform === 'appleMusic' && !payload.am) payload.am = parsedSource.id;
      if (parsedSource.platform === 'youtube' && !payload.yt) payload.yt = parsedSource.id;
    }

    const preferredOrder = [
      links.spotify && links.spotify.entityUniqueId,
      links.appleMusic && links.appleMusic.entityUniqueId,
      apiData && apiData.entityUniqueId,
      links.youtubeMusic && links.youtubeMusic.entityUniqueId,
      links.youtube && links.youtube.entityUniqueId
    ].filter(Boolean);

    let title = '';
    let artist = '';
    let thumbnail = '';

    for (const uid of preferredOrder) {
      const ent = entities[uid];
      if (!ent) continue;
      if (!title && ent.title) title = ent.title;
      if (!artist && ent.artistName) artist = ent.artistName;
      if (!thumbnail && ent.thumbnailUrl) thumbnail = ent.thumbnailUrl;
    }

    for (const key of Object.keys(entities)) {
      const ent = entities[key];
      if (!title && ent.title) title = ent.title;
      if (!artist && ent.artistName) artist = ent.artistName;
      if (!thumbnail && ent.thumbnailUrl) thumbnail = ent.thumbnailUrl;
    }

    if (title) payload.t = title.slice(0, 120);
    if (artist) payload.a = artist.slice(0, 100);
    if (thumbnail) payload.i = compressThumbnail(thumbnail);

    const hasDedicatedMusicService = Boolean(
      payload.sp ||
      payload.am ||
      links.deezer ||
      links.tidal ||
      links.amazonMusic ||
      links.soundcloud
    );

    const isConfirmedMusic =
      !parsedSource ||
      parsedSource.platform !== 'youtube' ||
      hasDedicatedMusicService;

    return { payload, isConfirmedMusic };
  }

  function buildUniversalUrl(baseUrl, payload) {
    if (!baseUrl || !payload) return '';
    const clean = {};
    for (const k of ['t', 'a', 'i', 'sp', 'ym', 'am', 'yt', 'src']) {
      if (payload[k]) clean[k] = payload[k];
    }
    const encoded = base64UrlEncode(JSON.stringify(clean));
    const cleanBase = baseUrl.split('?')[0];
    return `${cleanBase}?d=${encoded}`;
  }

  function decodeUniversalPayload(tokenOrUrl) {
    if (!tokenOrUrl || typeof tokenOrUrl !== 'string') return null;
    let token = tokenOrUrl;

    if (tokenOrUrl.includes('?') || tokenOrUrl.includes('#') || /^https?:\/\/|^chrome-extension:\/\//i.test(tokenOrUrl)) {
      try {
        const u = new URL(tokenOrUrl);
        token = u.searchParams.get('d') || '';
        if (!token && u.hash) {
          const hashParams = new URLSearchParams(u.hash.replace(/^#/, ''));
          token = hashParams.get('d') || '';
        }
      } catch (_) {
        const m = tokenOrUrl.match(/[?&#]d=([A-Za-z0-9_-]+)/);
        token = m ? m[1] : '';
      }
    }

    if (!token) return null;

    try {
      const jsonStr = base64UrlDecode(token);
      const raw = JSON.parse(jsonStr);
      if (!raw || typeof raw !== 'object') return null;

      // Derive a fallback title hint from Apple Music slug if title wasn't populated yet
      let derivedTitle = raw.t || '';
      if (!derivedTitle && raw.am) {
        const slugMatch = raw.am.match(/^[a-z]{2,3}\/(?:album|song)\/([^/?]+)\//i);
        if (slugMatch && slugMatch[1] !== '_') {
          derivedTitle = slugMatch[1]
            .replace(/-/g, ' ')
            .replace(/\b\w/g, (c) => c.toUpperCase());
        }
      }

      return {
        title: derivedTitle || 'Shared Song',
        artist: raw.a || '',
        thumbnailUrl: expandThumbnail(raw.i || ''),
        spotifyId: raw.sp || '',
        youtubeMusicId: raw.ym || '',
        appleMusicPath: raw.am || '',
        youtubeId: raw.yt || '',
        sourcePlatform: raw.src || ''
      };
    } catch (_) {
      return null;
    }
  }

  /**
   * Reconstruct at least one canonical source URL from a decoded payload
   * (allows the Chooser page itself to resolve missing platforms via Odesli if needed).
   */
  function getSourceUrlFromDecoded(decoded) {
    if (!decoded) return '';
    if (decoded.spotifyId) return `https://open.spotify.com/track/${decoded.spotifyId}`;
    if (decoded.appleMusicPath) return `https://music.apple.com/${decoded.appleMusicPath}`;
    if (decoded.youtubeMusicId) return `https://music.youtube.com/watch?v=${decoded.youtubeMusicId}`;
    if (decoded.youtubeId) return `https://www.youtube.com/watch?v=${decoded.youtubeId}`;
    return '';
  }

  /**
   * Build actionable Web Player and Desktop/Native App target descriptors
   * for all 4 core platforms. Every platform ALWAYS gets valid clickable URLs!
   */
  function buildPlatformTargets(decoded, userAgent) {
    if (!decoded) return [];
    const ua = (userAgent || (typeof navigator !== 'undefined' ? navigator.userAgent : '') || '').toLowerCase();
    const isAndroid = /android/.test(ua);
    const isIOS = /iphone|ipad|ipod/.test(ua);
    const isMobile = isAndroid || isIOS;

    const queryTerms = [decoded.title !== 'Shared Song' ? decoded.title : '', decoded.artist]
      .filter(Boolean)
      .join(' ')
      .trim();
    const searchQuery = encodeURIComponent(queryTerms);

    return [
      {
        key: 'spotify',
        name: 'Spotify',
        available: Boolean(decoded.spotifyId),
        webUrl: decoded.spotifyId
          ? `https://open.spotify.com/track/${decoded.spotifyId}`
          : (searchQuery ? `https://open.spotify.com/search/${searchQuery}` : 'https://open.spotify.com'),
        appUrl: decoded.spotifyId
          ? `spotify:track:${decoded.spotifyId}`
          : (searchQuery ? `https://open.spotify.com/search/${searchQuery}` : 'https://open.spotify.com'),
        appMode: decoded.spotifyId ? 'uri' : 'web',
        appLabel: isMobile ? 'Open App' : 'Desktop App',
        webLabel: 'Web Player'
      },
      {
        key: 'youtubeMusic',
        name: 'YouTube Music',
        available: Boolean(decoded.youtubeMusicId),
        webUrl: decoded.youtubeMusicId
          ? `https://music.youtube.com/watch?v=${decoded.youtubeMusicId}`
          : (searchQuery ? `https://music.youtube.com/search?q=${searchQuery}` : 'https://music.youtube.com'),
        appUrl: decoded.youtubeMusicId
          ? (isIOS
              ? `youtubemusic://watch?v=${decoded.youtubeMusicId}`
              : isAndroid
                ? `intent://music.youtube.com/watch?v=${decoded.youtubeMusicId}#Intent;package=com.google.android.apps.youtube.music;scheme=https;end`
                : `https://music.youtube.com/watch?v=${decoded.youtubeMusicId}`)
          : (searchQuery ? `https://music.youtube.com/search?q=${searchQuery}` : 'https://music.youtube.com'),
        appMode: isMobile && decoded.youtubeMusicId ? 'uri' : 'pwa-window',
        appLabel: isMobile ? 'Open App' : 'App Window',
        webLabel: 'Web Player'
      },
      {
        key: 'appleMusic',
        name: 'Apple Music',
        available: Boolean(decoded.appleMusicPath),
        webUrl: decoded.appleMusicPath
          ? `https://music.apple.com/${decoded.appleMusicPath}`
          : (searchQuery ? `https://music.apple.com/us/search?term=${searchQuery}` : 'https://music.apple.com'),
        appUrl: decoded.appleMusicPath
          ? `music://music.apple.com/${decoded.appleMusicPath}`
          : (searchQuery ? `https://music.apple.com/us/search?term=${searchQuery}` : 'https://music.apple.com'),
        appMode: decoded.appleMusicPath ? 'uri' : 'web',
        appLabel: isMobile ? 'Open App' : 'Desktop App',
        webLabel: 'Web Player'
      },
      {
        key: 'youtube',
        name: 'YouTube',
        available: Boolean(decoded.youtubeId),
        webUrl: decoded.youtubeId
          ? `https://www.youtube.com/watch?v=${decoded.youtubeId}`
          : (searchQuery ? `https://www.youtube.com/results?search_query=${searchQuery}` : 'https://www.youtube.com'),
        appUrl: decoded.youtubeId
          ? (isIOS
              ? `vnd.youtube://${decoded.youtubeId}`
              : isAndroid
                ? `intent://www.youtube.com/watch?v=${decoded.youtubeId}#Intent;package=com.google.android.youtube;scheme=https;end`
                : `https://www.youtube.com/watch?v=${decoded.youtubeId}`)
          : (searchQuery ? `https://www.youtube.com/results?search_query=${searchQuery}` : 'https://www.youtube.com'),
        appMode: isMobile && decoded.youtubeId ? 'uri' : 'pwa-window',
        appLabel: isMobile ? 'Open App' : 'App Window',
        webLabel: 'Web Player'
      }
    ];
  }

  const SongUtils = {
    CORE_PLATFORMS,
    compressThumbnail,
    expandThumbnail,
    base64UrlEncode,
    base64UrlDecode,
    extractCandidateUrl,
    parseSongUrl,
    buildFallbackPayload,
    buildPayloadFromOdesli,
    buildUniversalUrl,
    decodeUniversalPayload,
    getSourceUrlFromDecoded,
    buildPlatformTargets
  };

  root.SongUtils = SongUtils;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = SongUtils;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
