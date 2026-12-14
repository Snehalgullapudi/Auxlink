/**
 * auxlink MAIN-world Clipboard Hook (v3)
 * Hooks Clipboard.prototype.writeText, navigator.clipboard.writeText,
 * Clipboard.prototype.write, DataTransfer.prototype.setData, and Document.prototype.execCommand.
 */
(function () {
  'use strict';

  const OUT_SOURCE = 'UNISON_MAIN_CLIPBOARD_HOOK';
  const IN_SOURCE = 'UNISON_ISOLATED_CONTENT';

  let bypassUntil = 0;

  function isBypassed() {
    return Date.now() < bypassUntil;
  }

  function looksLikePotentialSongText(text) {
    if (!text || typeof text !== 'string' || text.length > 500) return false;
    if (/[?&]d=[A-Za-z0-9_-]{12,}/.test(text)) return false;
    return /(spotify\.com\/.*track\/|spotify:track:|spotify\.link\/|music\.youtube\.com\/watch|music\.apple\.com\/|itunes\.apple\.com\/|youtube\.com\/(?:watch|shorts\/)|youtu\.be\/)/i.test(
      text
    );
  }

  function notifyContentScript(text) {
    if (isBypassed()) return;
    try {
      window.postMessage(
        {
          source: OUT_SOURCE,
          type: 'CLIPBOARD_WRITE_INTERCEPTED',
          text
        },
        '*'
      );
    } catch (_) {}
  }

  // Preserve original native methods across extension reloads so we never double-wrap
  if (!window.__unisonNativeClipboard) {
    window.__unisonNativeClipboard = {
      protoWriteText:
        typeof Clipboard !== 'undefined' && Clipboard.prototype ? Clipboard.prototype.writeText : null,
      protoWrite:
        typeof Clipboard !== 'undefined' && Clipboard.prototype ? Clipboard.prototype.write : null,
      dtSetData:
        typeof DataTransfer !== 'undefined' && DataTransfer.prototype ? DataTransfer.prototype.setData : null,
      execCommand:
        typeof Document !== 'undefined' && Document.prototype ? Document.prototype.execCommand : null
    };
  }

  const natives = window.__unisonNativeClipboard;

  // 1. Hook Clipboard.prototype.writeText AND clear any stale own-property on navigator.clipboard
  try {
    if (navigator.clipboard && Object.prototype.hasOwnProperty.call(navigator.clipboard, 'writeText')) {
      try {
        delete navigator.clipboard.writeText;
      } catch (_) {}
    }

    if (natives.protoWriteText && typeof Clipboard !== 'undefined' && Clipboard.prototype) {
      const wrappedWriteText = async function (text) {
        const str = typeof text === 'string' ? text : String(text ?? '');
        const res = await natives.protoWriteText.call(this, str);
        if (!isBypassed() && looksLikePotentialSongText(str)) {
          notifyContentScript(str);
        }
        return res;
      };

      Object.defineProperty(Clipboard.prototype, 'writeText', {
        configurable: true,
        writable: true,
        value: wrappedWriteText
      });
    }
  } catch (_) {}

  // 2. Hook Clipboard.prototype.write
  try {
    if (navigator.clipboard && Object.prototype.hasOwnProperty.call(navigator.clipboard, 'write')) {
      try {
        delete navigator.clipboard.write;
      } catch (_) {}
    }

    if (natives.protoWrite && typeof Clipboard !== 'undefined' && Clipboard.prototype) {
      Object.defineProperty(Clipboard.prototype, 'write', {
        configurable: true,
        writable: true,
        value: async function (items) {
          const res = await natives.protoWrite.call(this, items);
          if (!isBypassed() && items) {
            try {
              for (const item of items) {
                if (item && item.types && Array.from(item.types).includes('text/plain')) {
                  const blob = await item.getType('text/plain');
                  const text = await blob.text();
                  if (looksLikePotentialSongText(text)) {
                    notifyContentScript(text);
                    break;
                  }
                }
              }
            } catch (_) {}
          }
          return res;
        }
      });
    }
  } catch (_) {}

  // 3. Hook DataTransfer.prototype.setData
  try {
    if (natives.dtSetData && typeof DataTransfer !== 'undefined' && DataTransfer.prototype) {
      Object.defineProperty(DataTransfer.prototype, 'setData', {
        configurable: true,
        writable: true,
        value: function (format, data) {
          const str = typeof data === 'string' ? data : String(data ?? '');
          const res = natives.dtSetData.call(this, format, str);
          if (
            !isBypassed() &&
            (!format || /^text\/plain$|^text$/i.test(format)) &&
            looksLikePotentialSongText(str)
          ) {
            notifyContentScript(str);
          }
          return res;
        }
      });
    }
  } catch (_) {}

  // 4. Hook Document.prototype.execCommand('copy') to inspect active input/textarea or selection before it's removed
  try {
    if (natives.execCommand && typeof Document !== 'undefined' && Document.prototype) {
      Object.defineProperty(Document.prototype, 'execCommand', {
        configurable: true,
        writable: true,
        value: function (command, showUI, value) {
          let candidate = '';
          if (!isBypassed() && typeof command === 'string' && command.toLowerCase() === 'copy') {
            try {
              const active = document.activeElement;
              if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') && active.value) {
                candidate = active.value;
              } else if (window.getSelection) {
                candidate = window.getSelection().toString();
              }
            } catch (_) {}
          }

          const res = natives.execCommand.call(this, command, showUI, value);
          if (!isBypassed() && candidate && looksLikePotentialSongText(candidate)) {
            notifyContentScript(candidate);
          }
          return res;
        }
      });
    }
  } catch (_) {}

  // Listen for bypass signals from content.js when writing converted URL back
  window.addEventListener('message', async (event) => {
    if (event.source !== window || !event.data || event.data.source !== IN_SOURCE) return;
    if (event.data.type === 'SET_BYPASS') {
      bypassUntil = Date.now() + (Number(event.data.durationMs) || 800);
    }
    if (event.data.type === 'WRITE_UNIVERSAL_TO_CLIPBOARD' && typeof event.data.text === 'string') {
      bypassUntil = Date.now() + 900;
      try {
        if (natives.protoWriteText && navigator.clipboard) {
          await natives.protoWriteText.call(navigator.clipboard, event.data.text);
        }
      } catch (_) {}
    }
  });
})();
