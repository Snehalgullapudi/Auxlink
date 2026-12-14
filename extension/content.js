/**
 * auxlink ISOLATED-world Content Script (v3)
 * - Cleanly supersedes older injected instances on extension reload without needing a tab refresh
 * - Captures copies via DOM `copy`, MAIN-world clipboard hooks, AND capture-phase Copy/Menu click + Ctrl+C inspector
 * - Writes converted Universal URLs directly from the extension's privileged ISOLATED world + Offscreen worker
 */
(function () {
  'use strict';

  const INSTANCE_ID = Math.random().toString(36).slice(2) + Date.now().toString(36);
  window.__unisonActiveInstanceId = INSTANCE_ID;

  function isCurrentInstance() {
    try {
      return window.__unisonActiveInstanceId === INSTANCE_ID && Boolean(chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  const HOOK_SOURCE = 'UNISON_MAIN_CLIPBOARD_HOOK';
  const OUT_TO_HOOK = 'UNISON_ISOLATED_CONTENT';

  let settings = {
    enabled: true,
    chooserBaseUrl: '',
    filterNonMusicYoutube: false
  };

  let suppressNextUntil = 0;
  let toastHost = null;
  let toastHideTimer = null;

  function getEffectiveBaseUrl() {
    const custom = (settings.chooserBaseUrl || '').trim();
    if (custom) return custom;
    try {
      return chrome.runtime.getURL('web/index.html');
    } catch (_) {
      return '';
    }
  }

  function refreshSettings() {
    if (!isCurrentInstance()) return;
    try {
      chrome.storage.local.get(['settings'], (res) => {
        if (chrome.runtime.lastError) return;
        if (res && res.settings) {
          settings = { ...settings, ...res.settings };
        }
      });
    } catch (_) {}
  }

  refreshSettings();

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (!isCurrentInstance()) return;
      if (area === 'local' && changes.settings && changes.settings.newValue) {
        settings = { ...settings, ...changes.settings.newValue };
      }
    });
  } catch (_) {}

  /**
   * Write text to clipboard from the ISOLATED content-script world, which possesses
   * the extension's `clipboardWrite` permission and runs inside the focused browser tab.
   */
  function copyFromIsolatedWorld(text) {
    if (!text || !document.body) return false;
    suppressNextUntil = Date.now() + 1200;

    try {
      window.postMessage({ source: OUT_TO_HOOK, type: 'SET_BYPASS', durationMs: 900 }, '*');
    } catch (_) {}

    let succeeded = false;
    const prevActive = document.activeElement;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    // Must stay inside viewport with non-zero dimensions and non-zero opacity for Blink selection
    ta.style.cssText =
      'position:fixed;top:0;left:0;width:2px;height:2px;padding:0;border:0;outline:0;box-shadow:none;background:transparent;color:transparent;z-index:-1;pointer-events:none;';

    try {
      document.body.appendChild(ta);
      ta.focus({ preventScroll: true });
      ta.select();
      ta.setSelectionRange(0, text.length);
      succeeded = document.execCommand('copy');
    } catch (_) {
      succeeded = false;
    } finally {
      ta.remove();
      if (prevActive && typeof prevActive.focus === 'function') {
        try {
          prevActive.focus({ preventScroll: true });
        } catch (_) {}
      }
    }

    // Also try MAIN-world native writeText if transient user activation is still live
    try {
      window.postMessage({ source: OUT_TO_HOOK, type: 'WRITE_UNIVERSAL_TO_CLIPBOARD', text }, '*');
    } catch (_) {}

    return succeeded;
  }

  function getSelectedTextFromPage() {
    const active = document.activeElement;
    if (
      active &&
      (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') &&
      typeof active.selectionStart === 'number' &&
      typeof active.selectionEnd === 'number' &&
      active.selectionStart !== active.selectionEnd
    ) {
      return active.value.slice(active.selectionStart, active.selectionEnd);
    }

    const sel = window.getSelection ? window.getSelection() : null;
    if (sel && sel.toString().trim()) {
      return sel.toString().trim();
    }

    if (active && active.tagName === 'A' && active.href) {
      return active.href;
    }

    return '';
  }

  function handleConversionResponse(response, fallbackOriginalUrl) {
    if (!response || response.skipped) return;
    if (response.ok && response.universalUrl) {
      copyFromIsolatedWorld(response.universalUrl);
      renderToast({
        state: 'success',
        title: 'Universal link copied',
        subtitle: response.label || 'Ready to share',
        universalUrl: response.universalUrl,
        originalUrl: response.originalUrl || fallbackOriginalUrl
      });
    }
  }

  function extractDomSongHint(parsed) {
    if (!parsed) return null;
    try {
      const host = window.location.hostname.toLowerCase();
      if (parsed.platform === 'spotify' && host.endsWith('spotify.com')) {
        const trackAnchor = document.querySelector(`a[href*="/track/${parsed.id}"]`);
        if (trackAnchor) {
          const title = (trackAnchor.textContent || '').trim();
          const container = trackAnchor.closest(
            '[data-testid="tracklist-row"], [data-testid="now-playing-widget"], [role="row"]'
          );
          let artist = '';
          if (container) {
            const artistLinks = Array.from(container.querySelectorAll('a[href*="/artist/"]'))
              .map((el) => (el.textContent || '').trim())
              .filter(Boolean);
            artist = [...new Set(artistLinks)].join(', ');
          }
          if (title) return { title, artist };
        }
        if (window.location.pathname.includes(`/track/${parsed.id}`)) {
          const h1 = document.querySelector('h1');
          const title = h1 ? (h1.textContent || '').trim() : '';
          const artistEl = document.querySelector('a[href*="/artist/"]');
          const artist = artistEl ? (artistEl.textContent || '').trim() : '';
          if (title) return { title, artist };
        }
      }
      if (parsed.platform === 'youtube' && host.endsWith('youtube.com')) {
        const curParams = new URLSearchParams(window.location.search);
        if (curParams.get('v') === parsed.id) {
          const rawDocTitle = (document.title || '').replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube$/i, '').trim();
          if (rawDocTitle) return { title: rawDocTitle, artist: '' };
        }
      }
    } catch (_) {}
    return null;
  }

  function requestBackgroundConversion(rawText, showLoadingToast) {
    if (!isCurrentInstance() || !settings.enabled) return;
    if (Date.now() < suppressNextUntil) return;
    if (!window.SongUtils) return;

    const baseUrl = getEffectiveBaseUrl();
    if (!baseUrl) return;

    const parsed = window.SongUtils.parseSongUrl(rawText, baseUrl);
    if (!parsed) return;

    const domHint = extractDomSongHint(parsed);

    if (showLoadingToast && (parsed.platform !== 'youtube' || !settings.filterNonMusicYoutube)) {
      renderToast({
        state: 'loading',
        title: 'Matching track…',
        subtitle: (domHint && domHint.title) || 'Finding Spotify, YT Music, Apple Music & YouTube'
      });
    }

    try {
      chrome.runtime.sendMessage(
        {
          type: 'CONVERT_SONG_URL',
          rawUrl: parsed.originalUrl,
          domHint
        },
        (response) => {
          if (chrome.runtime.lastError) return;
          handleConversionResponse(response, parsed.originalUrl);
        }
      );
    } catch (_) {}
  }

  let pollTimers = [];

  function triggerClipboardPollChecks() {
    if (!isCurrentInstance() || !settings.enabled) return;
    if (Date.now() < suppressNextUntil) return;

    for (const t of pollTimers) clearTimeout(t);
    pollTimers = [];

    // Poll at 160ms, 500ms, 1000ms, and 1600ms to catch async share-token fetches (like Spotify's ?si= token)
    for (const delay of [160, 500, 1000, 1600]) {
      const timerId = setTimeout(() => {
        if (!isCurrentInstance() || !settings.enabled) return;
        if (Date.now() < suppressNextUntil) return;
        try {
          chrome.runtime.sendMessage({ type: 'CHECK_CLIPBOARD_FOR_SONG' }, (response) => {
            if (chrome.runtime.lastError || !response) return;
            if (response.ok && response.universalUrl) {
              for (const t of pollTimers) clearTimeout(t);
              pollTimers = [];
              handleConversionResponse(response, response.originalUrl);
            }
          });
        } catch (_) {}
      }, delay);
      pollTimers.push(timerId);
    }
  }

  // 1. DOM Copy Event
  document.addEventListener(
    'copy',
    (event) => {
      if (!isCurrentInstance() || !settings.enabled) return;
      if (Date.now() < suppressNextUntil) return;
      if (!window.SongUtils) return;

      let text = '';
      try {
        if (event.clipboardData) {
          text = event.clipboardData.getData('text/plain') || '';
        }
      } catch (_) {}
      if (!text) {
        text = getSelectedTextFromPage();
      }

      if (text) {
        const baseUrl = getEffectiveBaseUrl();
        const parsed = window.SongUtils.parseSongUrl(text, baseUrl);
        if (parsed) {
          requestBackgroundConversion(parsed.originalUrl, true);
          return;
        }
      }

      // Even if copy selection wasn't readable directly, inspect clipboard right after copy completes
      triggerClipboardPollChecks();
    },
    false
  );

  // 2. Programmatic copy notifications from MAIN-world clipboard-hook.js
  window.addEventListener('message', (event) => {
    if (!isCurrentInstance()) return;
    if (event.source !== window || !event.data || event.data.source !== HOOK_SOURCE) {
      return;
    }
    if (event.data.type === 'CLIPBOARD_WRITE_INTERCEPTED' && typeof event.data.text === 'string') {
      requestBackgroundConversion(event.data.text, true);
    }
  });

  // 3. Capture-phase click/pointerup & Ctrl+C fail-safe (catches Spotify's React portal "Copy link to Song"
  //    even if e.stopPropagation() is used or native writeText was cached before extension reload!)
  function inspectInteractionForCopy(event) {
    if (!isCurrentInstance() || !settings.enabled) return;
    if (Date.now() < suppressNextUntil) return;

    const host = window.location.hostname.toLowerCase();
    const isMusicHost =
      host.endsWith('spotify.com') ||
      host === 'music.youtube.com' ||
      host.endsWith('music.apple.com') ||
      host.endsWith('youtube.com');

    const pathNodes =
      typeof event.composedPath === 'function' ? event.composedPath() : event.target ? [event.target] : [];

    for (const node of pathNodes) {
      if (!node || node === window || node === document || node.nodeType !== 1) continue;

      const tag = (node.tagName || '').toLowerCase();
      const id = (node.id || '').toLowerCase();
      const role = (node.getAttribute && (node.getAttribute('role') || '')).toLowerCase();
      const aria = (node.getAttribute && (node.getAttribute('aria-label') || '')).toLowerCase();
      const title = (node.getAttribute && (node.getAttribute('title') || '')).toLowerCase();

      // Catch YouTube's Polymer Share -> Copy button, player context menu, and Spotify's Copy menuitem
      if (
        tag === 'yt-copy-link-renderer' ||
        id === 'copy-button' ||
        /\b(copy|share)\b/.test(aria) ||
        /\b(copy|share)\b/.test(title)
      ) {
        triggerClipboardPollChecks();
        return;
      }

      if (
        tag === 'button' ||
        tag === 'a' ||
        tag === 'tp-yt-paper-item' ||
        role === 'menuitem' ||
        role === 'button' ||
        role === 'option' ||
        (node.classList && node.classList.contains('ytp-menuitem'))
      ) {
        const txt = (node.textContent || '').trim().toLowerCase();
        if (txt.length <= 80 && /\b(copy|share|link)\b/.test(txt)) {
          triggerClipboardPollChecks();
          return;
        }
        if (isMusicHost && role === 'menuitem') {
          triggerClipboardPollChecks();
          return;
        }
      }
    }
  }

  window.addEventListener('click', inspectInteractionForCopy, true);
  window.addEventListener('pointerup', inspectInteractionForCopy, true);
  window.addEventListener('mouseup', inspectInteractionForCopy, true);

  // Detect browser URL-bar copy (Ctrl+L -> Ctrl+C) & native right-click "Copy link address"
  function snapshotClipboardBaseline() {
    if (!isCurrentInstance() || !settings.enabled) return;
    try {
      chrome.runtime.sendMessage({ type: 'SNAPSHOT_CLIPBOARD_BASELINE' }, () => {
        void chrome.runtime.lastError;
      });
    } catch (_) {}
  }

  function checkExternalClipboardChange() {
    if (!isCurrentInstance() || !settings.enabled) return;
    if (Date.now() < suppressNextUntil) return;
    const domHint = window.SongUtils
      ? extractDomSongHint(window.SongUtils.parseSongUrl(window.location.href, getEffectiveBaseUrl()))
      : null;
    try {
      chrome.runtime.sendMessage({ type: 'CHECK_IF_CLIPBOARD_CHANGED_TO_SONG', domHint }, (response) => {
        if (chrome.runtime.lastError || !response) return;
        handleConversionResponse(response, response.originalUrl);
      });
    } catch (_) {}
  }

  window.addEventListener('blur', snapshotClipboardBaseline, true);
  window.addEventListener('contextmenu', snapshotClipboardBaseline, true);
  window.addEventListener('focus', () => setTimeout(checkExternalClipboardChange, 120), true);
  document.addEventListener('mouseenter', checkExternalClipboardChange, true);

  window.addEventListener(
    'keydown',
    (event) => {
      if (!isCurrentInstance() || !settings.enabled) return;
      if ((event.ctrlKey || event.metaKey) && event.key && event.key.toLowerCase() === 'c') {
        triggerClipboardPollChecks();
      }
    },
    true
  );

  // 4. Toast messages from Context Menu / Keyboard Shortcut
  try {
    chrome.runtime.onMessage.addListener((message) => {
      if (!isCurrentInstance()) return;
      if (!message || message.type !== 'SHOW_UNISON_TOAST') return;
      if (message.payload && message.payload.universalUrl) {
        copyFromIsolatedWorld(message.payload.universalUrl);
      }
      renderToast(message.payload || {});
    });
  } catch (_) {}

  function ensureToastRoot() {
    const existing = document.getElementById('unison-song-toast-host');
    if (existing && existing.shadowRoot) {
      toastHost = existing;
      return existing.shadowRoot;
    }

    toastHost = document.createElement('div');
    toastHost.id = 'unison-song-toast-host';
    const shadow = toastHost.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
      }
      .toast {
        position: fixed;
        right: 18px;
        bottom: 18px;
        z-index: 2147483647;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Helvetica, Arial, sans-serif;
        -webkit-font-smoothing: antialiased;
        background: #e6decb;
        color: #23201b;
        border: 1px solid #b5a890;
        border-radius: 8px;
        padding: 11px 14px;
        min-width: 265px;
        max-width: 360px;
        box-shadow: 0 8px 24px rgba(35, 32, 27, 0.16);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        animation: fadeUp 0.16s ease-out;
      }
      @keyframes fadeUp {
        from { opacity: 0; transform: translateY(6px); }
        to { opacity: 1; transform: translateY(0); }
      }
      .left {
        display: flex;
        align-items: center;
        gap: 10px;
        min-width: 0;
      }
      .badge-icon {
        width: 22px;
        height: 22px;
        color: #23201b;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      .text-col {
        min-width: 0;
      }
      .title {
        font-size: 12.5px;
        font-weight: 550;
        color: #23201b;
        line-height: 1.25;
      }
      .subtitle {
        font-size: 11.5px;
        color: #5c554a;
        margin-top: 2px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      button {
        all: unset;
        cursor: pointer;
        font-size: 11.5px;
        font-weight: 500;
        padding: 4px 9px;
        border-radius: 5px;
        background: #dcd2bf;
        color: #23201b;
        border: 1px solid #a69980;
        transition: background 0.12s ease;
      }
      button:hover {
        background: #d2c7b1;
      }
      button.open-btn {
        background: #23201b;
        border-color: #23201b;
        color: #efe8da;
      }
      button.open-btn:hover {
        background: #38332b;
      }
    `;

    const wrapper = document.createElement('div');
    wrapper.id = 'toast-container';
    shadow.appendChild(style);
    shadow.appendChild(wrapper);
    document.documentElement.appendChild(toastHost);
    return shadow;
  }

  function hideToast() {
    if (toastHideTimer) {
      clearTimeout(toastHideTimer);
      toastHideTimer = null;
    }
    if (toastHost && toastHost.shadowRoot) {
      const container = toastHost.shadowRoot.getElementById('toast-container');
      if (container) container.innerHTML = '';
    }
  }

  function renderToast({ state, title, subtitle, universalUrl, originalUrl }) {
    if (!document.documentElement) return;
    const shadow = ensureToastRoot();
    const container = shadow.getElementById('toast-container');
    if (!container) return;

    if (toastHideTimer) {
      clearTimeout(toastHideTimer);
      toastHideTimer = null;
    }

    container.innerHTML = '';

    const toast = document.createElement('div');
    toast.className = 'toast';

    const left = document.createElement('div');
    left.className = 'left';

    const icon = document.createElement('div');
    icon.className = 'badge-icon';
    icon.innerHTML =
      state === 'loading'
        ? `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="7" stroke-dasharray="28" stroke-dashoffset="8"/></svg>`
        : `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="9.5" cy="12" r="5.5"/><circle cx="14.5" cy="12" r="5.5"/></svg>`;

    const textCol = document.createElement('div');
    textCol.className = 'text-col';

    const titleEl = document.createElement('div');
    titleEl.className = 'title';
    titleEl.textContent = title || 'Universal link';

    const subEl = document.createElement('div');
    subEl.className = 'subtitle';
    subEl.textContent = subtitle || '';

    textCol.appendChild(titleEl);
    if (subtitle) textCol.appendChild(subEl);
    left.appendChild(icon);
    left.appendChild(textCol);
    toast.appendChild(left);

    const actions = document.createElement('div');
    actions.className = 'actions';

    if (universalUrl) {
      const openBtn = document.createElement('button');
      openBtn.className = 'open-btn';
      openBtn.textContent = 'Open';
      openBtn.addEventListener('click', () => {
        window.open(universalUrl, '_blank', 'noopener');
        hideToast();
      });
      actions.appendChild(openBtn);
    }

    if (originalUrl) {
      const undoBtn = document.createElement('button');
      undoBtn.textContent = 'Undo';
      undoBtn.title = 'Restore original link to clipboard';
      undoBtn.addEventListener('click', () => {
        copyFromIsolatedWorld(originalUrl);
        chrome.runtime.sendMessage(
          { type: 'RESTORE_RAW_CLIPBOARD', text: originalUrl },
          () => {
            renderToast({
              state: 'info',
              title: 'Restored original link',
              subtitle: originalUrl
            });
          }
        );
      });
      actions.appendChild(undoBtn);
    }

    if (actions.childNodes.length > 0) {
      toast.appendChild(actions);
    }

    container.appendChild(toast);

    toastHideTimer = setTimeout(hideToast, state === 'loading' ? 6000 : 4800);
  }
})();
