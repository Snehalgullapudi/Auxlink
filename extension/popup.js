(function () {
  'use strict';

  const DEFAULT_SETTINGS = {
    enabled: true,
    chooserBaseUrl: '',
    filterNonMusicYoutube: false
  };

  let currentSettings = { ...DEFAULT_SETTINGS };
  let lastTabUniversalUrl = '';

  function updateModeBadge(chooserBaseUrl) {
    const badge = document.getElementById('mode-badge');
    const helper = document.getElementById('host-helper-text');
    const trimmed = (chooserBaseUrl || '').trim();

    if (trimmed && /^https?:\/\//i.test(trimmed)) {
      badge.textContent = 'Hosted';
      helper.textContent = 'Links use your hosted chooser and work for anyone.';
    } else {
      badge.textContent = 'Local preview';
      helper.innerHTML = 'Leave blank for local preview. Host <code>web/</code> to share links with others.';
    }
  }

  async function saveSettings(partial) {
    currentSettings = { ...currentSettings, ...partial };
    await chrome.storage.local.set({ settings: currentSettings });
    updateModeBadge(currentSettings.chooserBaseUrl);
  }

  function renderRecentLinks(recentLinks) {
    const listEl = document.getElementById('recent-list');
    const clearBtn = document.getElementById('clear-history-btn');
    listEl.innerHTML = '';

    if (!recentLinks || recentLinks.length === 0) {
      clearBtn.classList.add('hidden');
      const empty = document.createElement('div');
      empty.className = 'empty-recent';
      empty.textContent = 'No links copied yet.';
      listEl.appendChild(empty);
      return;
    }

    clearBtn.classList.remove('hidden');

    for (const item of recentLinks) {
      const row = document.createElement('div');
      row.className = 'recent-item';

      const meta = document.createElement('div');
      meta.className = 'recent-meta';

      const title = document.createElement('div');
      title.className = 'recent-title';
      title.textContent = item.title || 'Shared Song';

      const artist = document.createElement('div');
      artist.className = 'recent-artist';
      artist.textContent = item.artist || item.sourcePlatform || '';

      meta.appendChild(title);
      meta.appendChild(artist);

      const btns = document.createElement('div');
      btns.className = 'recent-btns';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'mini-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        await navigator.clipboard.writeText(item.universalUrl);
        copyBtn.textContent = 'Copied';
        setTimeout(() => {
          copyBtn.textContent = 'Copy';
        }, 1400);
      });

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'mini-btn';
      openBtn.textContent = 'Open';
      openBtn.addEventListener('click', () => {
        chrome.tabs.create({ url: item.universalUrl });
      });

      btns.appendChild(copyBtn);
      btns.appendChild(openBtn);
      row.appendChild(meta);
      row.appendChild(btns);
      listEl.appendChild(row);
    }
  }

  async function refreshRecent() {
    const { recentLinks = [] } = await chrome.storage.local.get(['recentLinks']);
    renderRecentLinks(recentLinks);
  }

  async function initActiveTabCard() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url) return;

    const baseUrl = (currentSettings.chooserBaseUrl || '').trim() || chrome.runtime.getURL('web/index.html');
    const parsed = window.SongUtils.parseSongUrl(tab.url, baseUrl);
    if (!parsed) return;

    const card = document.getElementById('current-tab-card');
    const titleEl = document.getElementById('current-tab-title');
    const copyBtn = document.getElementById('copy-tab-btn');
    const openBtn = document.getElementById('open-tab-chooser-btn');

    titleEl.textContent = tab.title || parsed.canonicalUrl;
    card.classList.remove('hidden');

    copyBtn.addEventListener('click', () => {
      copyBtn.disabled = true;
      copyBtn.textContent = 'Matching…';
      chrome.runtime.sendMessage({ type: 'CONVERT_SONG_URL', rawUrl: tab.url, force: true }, async (res) => {
        copyBtn.disabled = false;
        if (res && res.ok) {
          lastTabUniversalUrl = res.universalUrl;
          try {
            await navigator.clipboard.writeText(res.universalUrl);
          } catch (_) {}
          copyBtn.textContent = 'Copied';
          await refreshRecent();
          setTimeout(() => {
            copyBtn.textContent = 'Copy universal link';
          }, 1800);
        } else {
          copyBtn.textContent = 'Unavailable';
        }
      });
    });

    openBtn.addEventListener('click', () => {
      if (lastTabUniversalUrl) {
        chrome.tabs.create({ url: lastTabUniversalUrl });
        return;
      }
      openBtn.disabled = true;
      chrome.runtime.sendMessage({ type: 'CONVERT_SONG_URL', rawUrl: tab.url, force: true }, async (res) => {
        openBtn.disabled = false;
        if (res && res.ok && res.universalUrl) {
          lastTabUniversalUrl = res.universalUrl;
          await refreshRecent();
          chrome.tabs.create({ url: res.universalUrl });
        }
      });
    });
  }

  async function init() {
    const { settings = {}, recentLinks = [] } = await chrome.storage.local.get(['settings', 'recentLinks']);
    currentSettings = { ...DEFAULT_SETTINGS, ...settings };

    const enabledToggle = document.getElementById('enabled-toggle');
    const chooserUrlInput = document.getElementById('chooser-url-input');
    const saveUrlBtn = document.getElementById('save-url-btn');
    const ytFilterCheckbox = document.getElementById('yt-filter-checkbox');
    const manualInput = document.getElementById('manual-url-input');
    const manualBtn = document.getElementById('manual-convert-btn');
    const manualStatus = document.getElementById('manual-status');
    const clearHistoryBtn = document.getElementById('clear-history-btn');

    enabledToggle.checked = Boolean(currentSettings.enabled);
    chooserUrlInput.value = currentSettings.chooserBaseUrl || '';
    ytFilterCheckbox.checked = Boolean(currentSettings.filterNonMusicYoutube);
    updateModeBadge(currentSettings.chooserBaseUrl);
    renderRecentLinks(recentLinks);

    enabledToggle.addEventListener('change', () => {
      saveSettings({ enabled: enabledToggle.checked });
    });

    ytFilterCheckbox.addEventListener('change', () => {
      saveSettings({ filterNonMusicYoutube: ytFilterCheckbox.checked });
    });

    saveUrlBtn.addEventListener('click', async () => {
      const val = chooserUrlInput.value.trim();
      if (val && !/^https?:\/\/\S+$/i.test(val)) {
        saveUrlBtn.textContent = 'Invalid';
        setTimeout(() => {
          saveUrlBtn.textContent = 'Save';
        }, 1500);
        return;
      }
      await saveSettings({ chooserBaseUrl: val });
      chrome.runtime.sendMessage({ type: 'REBUILD_RECENT_URLS' }, (res) => {
        if (res && res.recentLinks) {
          renderRecentLinks(res.recentLinks);
        }
      });
      saveUrlBtn.textContent = 'Saved';
      setTimeout(() => {
        saveUrlBtn.textContent = 'Save';
      }, 1400);
    });

    manualBtn.addEventListener('click', () => {
      const rawUrl = manualInput.value.trim();
      if (!rawUrl) return;

      manualBtn.disabled = true;
      manualBtn.textContent = '…';
      manualStatus.classList.add('hidden');

      chrome.runtime.sendMessage({ type: 'CONVERT_SONG_URL', rawUrl, force: true }, async (res) => {
        manualBtn.disabled = false;
        manualBtn.textContent = 'Copy';
        manualStatus.classList.remove('hidden');

        if (res && res.ok) {
          try {
            await navigator.clipboard.writeText(res.universalUrl);
          } catch (_) {}
          manualStatus.className = 'status-msg';
          manualStatus.textContent = `Copied: ${res.label}`;
          manualInput.value = '';
          await refreshRecent();
        } else {
          manualStatus.className = 'status-msg error';
          manualStatus.textContent = 'Not a recognized track URL.';
        }
      });
    });

    clearHistoryBtn.addEventListener('click', async () => {
      await chrome.storage.local.set({ recentLinks: [] });
      renderRecentLinks([]);
    });

    await initActiveTabCard();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
