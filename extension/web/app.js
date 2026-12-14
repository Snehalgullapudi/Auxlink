(function () {
  'use strict';

  const PREF_STORAGE_KEY = 'unison_preferred_music_app_v1';
  const AUTO_OPEN_DELAY_MS = 1600;

  const PLATFORM_SVGS = {
    spotify: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"><path d="M6.5 9.5c3.6-1 7.6-.8 11 .8"/><path d="M7.5 12.8c2.8-.8 5.9-.6 8.6.7"/><path d="M8.5 15.9c2.1-.5 4.4-.4 6.3.5"/></svg>`,
    youtubeMusic: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"><circle cx="12" cy="12" r="7.5"/><polygon points="10.4,9.3 15.2,12 10.4,14.7" fill="currentColor" stroke="none"/></svg>`,
    appleMusic: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"><path d="M9 17.5V7.2l8-1.7v10"/><circle cx="7.2" cy="17.5" r="1.8"/><circle cx="15.2" cy="15.5" r="1.8"/></svg>`,
    youtube: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"><rect x="3.5" y="6" width="17" height="12" rx="3"/><polygon points="10.5,9.5 15,12 10.5,14.5" fill="currentColor" stroke="none"/></svg>`
  };

  let autoOpenTimer = null;
  let currentDecoded = null;

  function loadSavedPref() {
    try {
      const raw = localStorage.getItem(PREF_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.platform && (parsed.mode === 'app' || parsed.mode === 'web')) {
        return parsed;
      }
    } catch (_) {}
    return null;
  }

  function savePref(platform, mode) {
    try {
      if (!platform || !mode) {
        localStorage.removeItem(PREF_STORAGE_KEY);
        return;
      }
      localStorage.setItem(PREF_STORAGE_KEY, JSON.stringify({ platform, mode }));
    } catch (_) {}
  }

  function cancelAutoOpen() {
    if (autoOpenTimer) {
      clearTimeout(autoOpenTimer);
      autoOpenTimer = null;
    }
    const banner = document.getElementById('auto-banner');
    if (banner) banner.classList.add('hidden');
  }

  function launchTarget(target, mode) {
    if (!target) return;
    cancelAutoOpen();

    if (mode === 'web' || target.appMode === 'web') {
      if (target.webUrl) {
        window.location.href = target.webUrl;
      }
      return;
    }

    // App mode
    if (target.appMode === 'uri' && target.appUrl) {
      showPostLaunchBanner(target);
      const a = document.createElement('a');
      a.href = target.appUrl;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => a.remove(), 200);
      return;
    }

    if (target.appMode === 'pwa-window' && target.appUrl) {
      const width = 460;
      const height = 740;
      const left = Math.max(0, Math.round((window.screen.width - width) / 2));
      const top = Math.max(0, Math.round((window.screen.height - height) / 2));
      const popup = window.open(
        target.appUrl,
        `unison_${target.key}`,
        `width=${width},height=${height},left=${left},top=${top},menubar=no,toolbar=no,location=no,status=no`
      );
      if (!popup) {
        window.location.href = target.webUrl;
      } else {
        showPostLaunchBanner(target);
      }
    }
  }

  function showPostLaunchBanner(target) {
    const banner = document.getElementById('auto-banner');
    const bannerText = document.getElementById('auto-banner-text');
    const cancelBtn = document.getElementById('auto-cancel-btn');
    const fallbackBtn = document.getElementById('auto-web-fallback-btn');
    const track = document.getElementById('countdown-track');

    banner.classList.remove('hidden');
    track.classList.add('hidden');
    bannerText.textContent = `Opening ${target.name} app…`;
    cancelBtn.textContent = 'Dismiss';
    fallbackBtn.classList.remove('hidden');
    fallbackBtn.onclick = () => {
      if (target.webUrl) window.location.href = target.webUrl;
    };
    cancelBtn.onclick = () => {
      banner.classList.add('hidden');
    };
  }

  function syncDefaultSelectUI() {
    const selectEl = document.getElementById('default-player-select');
    const pref = loadSavedPref();
    const val = pref ? `${pref.platform}:${pref.mode}` : '';
    selectEl.value = val;

    document.querySelectorAll('.action-btn').forEach((btn) => {
      const isMatch = pref && btn.dataset.platform === pref.platform && btn.dataset.mode === pref.mode;
      btn.classList.toggle('is-preferred', Boolean(isMatch));
    });
  }

  function renderPlatformRows(decoded) {
    const targets = window.SongUtils.buildPlatformTargets(decoded);
    const sortedTargets = [...targets].sort((a, b) => Number(b.available) - Number(a.available));

    const listEl = document.getElementById('platforms-list');
    listEl.innerHTML = '';

    for (const target of sortedTargets) {
      const row = document.createElement('div');
      row.className = 'platform-row';
      row.title = `Open in ${target.name}`;

      const info = document.createElement('div');
      info.className = 'platform-info';

      const icon = document.createElement('div');
      icon.className = 'platform-icon';
      icon.innerHTML = PLATFORM_SVGS[target.key] || '';

      const textWrap = document.createElement('div');
      textWrap.className = 'platform-text';

      const nameEl = document.createElement('span');
      nameEl.className = 'platform-name';
      nameEl.textContent = target.name;

      const subEl = document.createElement('span');
      subEl.className = 'platform-sub';
      subEl.textContent = target.available ? 'Direct track' : 'Search track';

      textWrap.appendChild(nameEl);
      textWrap.appendChild(subEl);
      info.appendChild(icon);
      info.appendChild(textWrap);

      const actions = document.createElement('div');
      actions.className = 'platform-actions';

      // Every platform always offers both App and Web buttons!
      const appBtn = document.createElement('button');
      appBtn.type = 'button';
      appBtn.className = 'action-btn primary-app';
      appBtn.dataset.platform = target.key;
      appBtn.dataset.mode = 'app';
      appBtn.textContent = 'App';
      appBtn.title = target.appLabel;
      appBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        launchTarget(target, 'app');
      });

      const webBtn = document.createElement('button');
      webBtn.type = 'button';
      webBtn.className = 'action-btn';
      webBtn.dataset.platform = target.key;
      webBtn.dataset.mode = 'web';
      webBtn.textContent = 'Web';
      webBtn.title = target.webLabel;
      webBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        launchTarget(target, 'web');
      });

      actions.appendChild(appBtn);
      actions.appendChild(webBtn);

      // Clicking anywhere on the row or app icon opens that app (respecting saved mode if same mode, else Web Player)
      row.addEventListener('click', () => {
        const pref = loadSavedPref();
        const preferredMode = pref ? pref.mode : 'web';
        launchTarget(target, preferredMode);
      });

      row.appendChild(info);
      row.appendChild(actions);
      listEl.appendChild(row);
    }

    syncDefaultSelectUI();
    return sortedTargets;
  }

  /**
   * If a fallback link was opened with only 1 platform resolved, try upgrading it
   * dynamically via the extension background worker or Odesli API.
   */
  async function tryUpgradeIncompletePayload(decoded) {
    const matchedCount = [
      decoded.spotifyId,
      decoded.youtubeMusicId,
      decoded.appleMusicPath,
      decoded.youtubeId
    ].filter(Boolean).length;

    if (matchedCount >= 3 && decoded.title !== 'Shared Song') {
      return;
    }

    const sourceUrl = window.SongUtils.getSourceUrlFromDecoded(decoded);
    if (!sourceUrl) return;

    let upgradedPayload = null;

    // 1. If running inside the extension (chrome-extension://...), ask service worker
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
      try {
        const res = await new Promise((resolve) => {
          chrome.runtime.sendMessage({ type: 'RESOLVE_PAYLOAD_ONLY', rawUrl: sourceUrl }, (r) => {
            if (chrome.runtime.lastError) resolve(null);
            else resolve(r);
          });
        });
        if (res && res.ok && res.payload) {
          upgradedPayload = res.payload;
        }
      } catch (_) {}
    }

    // 2. Fallback direct fetch if permitted
    if (!upgradedPayload) {
      try {
        const resp = await fetch(`https://api.song.link/v1-alpha.1/links?url=${encodeURIComponent(sourceUrl)}`);
        if (resp.ok) {
          const apiData = await resp.json();
          const parsedSource = window.SongUtils.parseSongUrl(sourceUrl);
          const built = window.SongUtils.buildPayloadFromOdesli(apiData, parsedSource);
          upgradedPayload = built.payload;
        }
      } catch (_) {}
    }

    if (!upgradedPayload) return;

    const baseUrl = window.location.origin + window.location.pathname;
    const upgradedUrl = window.SongUtils.buildUniversalUrl(baseUrl, upgradedPayload);
    const newDecoded = window.SongUtils.decodeUniversalPayload(upgradedUrl);
    if (!newDecoded) return;

    currentDecoded = newDecoded;
    window.history.replaceState(null, '', upgradedUrl);
    updateHeaderMetadata(newDecoded);
    renderPlatformRows(newDecoded);
  }

  function updateHeaderMetadata(decoded) {
    document.title = decoded.artist
      ? `${decoded.title} — ${decoded.artist}`
      : decoded.title;

    document.getElementById('song-title').textContent = decoded.title || 'Shared Song';
    document.getElementById('song-artist').textContent = decoded.artist || 'Choose where to play';

    const artImg = document.getElementById('song-art');
    const artFallback = document.getElementById('art-fallback');

    if (decoded.thumbnailUrl) {
      artImg.src = decoded.thumbnailUrl;
      artImg.onload = () => {
        artImg.classList.remove('hidden');
        artFallback.classList.add('hidden');
      };
      artImg.onerror = () => {
        artImg.classList.add('hidden');
        artFallback.classList.remove('hidden');
      };
    }
  }

  function renderChooser(decoded) {
    currentDecoded = decoded;
    const chooserCard = document.getElementById('chooser-card');
    const emptyCard = document.getElementById('empty-card');
    emptyCard.classList.add('hidden');
    chooserCard.classList.remove('hidden');

    updateHeaderMetadata(decoded);
    const sortedTargets = renderPlatformRows(decoded);

    const copyBtn = document.getElementById('copy-share-btn');
    const copyLabel = document.getElementById('copy-share-label');
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(window.location.href);
        copyLabel.textContent = 'Copied';
        setTimeout(() => {
          copyLabel.textContent = 'Copy';
        }, 1600);
      } catch (_) {}
    };

    const selectEl = document.getElementById('default-player-select');
    selectEl.onchange = () => {
      cancelAutoOpen();
      const val = selectEl.value;
      if (!val) {
        savePref('', '');
      } else {
        const [platform, mode] = val.split(':');
        savePref(platform, mode);
      }
      syncDefaultSelectUI();
    };

    const params = new URLSearchParams(window.location.search);
    const forceChoose = params.get('choose') === '1';
    const savedPref = loadSavedPref();

    if (savedPref && !forceChoose) {
      const matchedTarget = sortedTargets.find((t) => t.key === savedPref.platform);
      if (matchedTarget && matchedTarget.available) {
        startAutoOpenCountdown(matchedTarget, savedPref.mode);
      }
    }

    // Dynamically upgrade if missing platform IDs
    tryUpgradeIncompletePayload(decoded);
  }

  function startAutoOpenCountdown(target, mode) {
    const banner = document.getElementById('auto-banner');
    const bannerText = document.getElementById('auto-banner-text');
    const cancelBtn = document.getElementById('auto-cancel-btn');
    const fallbackBtn = document.getElementById('auto-web-fallback-btn');
    const track = document.getElementById('countdown-track');
    const bar = document.getElementById('countdown-bar');

    const modeLabel = mode === 'app' ? 'App' : 'Web';
    bannerText.textContent = `Auto-opening ${target.name} (${modeLabel})…`;
    fallbackBtn.classList.add('hidden');
    track.classList.remove('hidden');
    banner.classList.remove('hidden');

    bar.style.transition = 'none';
    bar.style.transform = 'scaleX(1)';
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        bar.style.transition = `transform ${AUTO_OPEN_DELAY_MS}ms linear`;
        bar.style.transform = 'scaleX(0)';
      });
    });

    cancelBtn.textContent = 'Stay & choose';
    cancelBtn.onclick = () => {
      cancelAutoOpen();
    };

    autoOpenTimer = setTimeout(() => {
      autoOpenTimer = null;
      const latestTargets = window.SongUtils.buildPlatformTargets(currentDecoded);
      const latestTarget = latestTargets.find((t) => t.key === target.key) || target;
      launchTarget(latestTarget, mode);
    }, AUTO_OPEN_DELAY_MS);
  }

  function renderEmptyLanding() {
    const emptyCard = document.getElementById('empty-card');
    const chooserCard = document.getElementById('chooser-card');
    chooserCard.classList.add('hidden');
    emptyCard.classList.remove('hidden');

    const baseUrl = window.location.origin + window.location.pathname;
    document.getElementById('current-base-url').textContent = baseUrl;

    const copyBaseBtn = document.getElementById('copy-base-url-btn');
    copyBaseBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(baseUrl);
        copyBaseBtn.textContent = 'Copied';
        setTimeout(() => {
          copyBaseBtn.textContent = 'Copy';
        }, 1600);
      } catch (_) {}
    };

    document.getElementById('preview-demo-btn').onclick = () => {
      const demoPayload = {
        t: 'Blinding Lights',
        a: 'The Weeknd',
        sp: '0VjIjW4GlUZAMYd2vXMi3b',
        ym: 'fHI8X4OXluQ',
        am: 'us/album/after-hours/1499378108?i=1499378607',
        yt: '4NRXx6U8ABQ',
        i: '~y:4NRXx6U8ABQ:hqdefault',
        src: 'spotify'
      };
      const demoUrl = window.SongUtils.buildUniversalUrl(baseUrl, demoPayload);
      window.location.href = demoUrl;
    };
  }

  function init() {
    const decoded = window.SongUtils.decodeUniversalPayload(window.location.href);
    if (decoded && (decoded.spotifyId || decoded.youtubeMusicId || decoded.appleMusicPath || decoded.youtubeId)) {
      renderChooser(decoded);
    } else {
      renderEmptyLanding();
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
