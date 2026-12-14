(function () {
  'use strict';

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.target !== 'offscreen') {
      return false;
    }

    const textarea = document.getElementById('clipboard-area');

    if (message.type === 'OFFSCREEN_WRITE_CLIPBOARD') {
      const text = typeof message.text === 'string' ? message.text : '';
      if (!text) {
        sendResponse({ ok: false, error: 'Empty text' });
        return false;
      }

      try {
        textarea.value = text;
        textarea.focus();
        textarea.select();
        textarea.setSelectionRange(0, text.length);
        const succeeded = document.execCommand('copy');
        textarea.value = '';
        sendResponse({ ok: Boolean(succeeded) });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
      return false;
    }

    if (message.type === 'OFFSCREEN_READ_CLIPBOARD') {
      try {
        textarea.value = '';
        textarea.focus();
        document.execCommand('paste');
        const text = textarea.value || '';
        textarea.value = '';
        sendResponse({ ok: true, text });
      } catch (err) {
        sendResponse({ ok: false, text: '', error: String(err) });
      }
      return false;
    }

    return false;
  });
})();
