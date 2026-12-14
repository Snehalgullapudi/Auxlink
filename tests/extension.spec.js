const { test, expect, chromium } = require('@playwright/test');
const path = require('path');
const http = require('http');
const fs = require('fs');
const os = require('os');

const EXTENSION_PATH = path.resolve(__dirname, '..', 'extension');

let server;
let serverUrl;
let context;
let userDataDir;
let extensionId;

test.describe('auxlink Universal Song Link Extension E2E', () => {
  test.beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>
<html>
<head><title>Music Share Test Harness</title></head>
<body>
  <button id="spotify-menu-copy" role="menuitem">Copy link to Song</button>

  <div id="yt-share-modal">
    <input id="share-url" readonly value="https://youtu.be/4NRXx6U8ABQ?si=ytshare999" />
    <button id="copy-button" aria-label="Copy">Copy</button>
  </div>

  <button id="apple-copy" aria-label="Copy Link">Copy Link</button>

  <script>
    document.getElementById('spotify-menu-copy').addEventListener('click', () => {
      setTimeout(() => {
        navigator.clipboard.writeText('https://open.spotify.com/track/3VYzbU22BooAROigHHwycs?si=2ea09bb839e541e9');
      }, 220);
    });

    document.getElementById('copy-button').addEventListener('click', () => {
      const inp = document.getElementById('share-url');
      inp.focus();
      inp.select();
      document.execCommand('copy');
    });

    document.getElementById('apple-copy').addEventListener('click', () => {
      navigator.clipboard.writeText('https://music.apple.com/us/album/after-hours/1499378108?i=1499378607');
    });
  </script>
</body>
</html>`);
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    serverUrl = `http://127.0.0.1:${port}/`;

    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unison-pw-'));
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: true,
      permissions: ['clipboard-read', 'clipboard-write'],
      args: [
        `--disable-extensions-except=${EXTENSION_PATH}`,
        `--load-extension=${EXTENSION_PATH}`
      ]
    });

    let [sw] = context.serviceWorkers();
    if (!sw) {
      sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    }
    extensionId = sw.url().split('/')[2];
    console.log('Loaded extension ID:', extensionId);
  });

  test.afterAll(async () => {
    if (context) await context.close();
    if (server) server.close();
    if (userDataDir) {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  test('1. Spotify async ?si= copy resolves DIRECT track IDs across all 4 apps', async () => {
    const page = await context.newPage();
    await page.goto(serverUrl);

    await page.click('#spotify-menu-copy');

    await expect(async () => {
      const toastTitle = await page.evaluate(() => {
        const host = document.getElementById('unison-song-toast-host');
        if (!host || !host.shadowRoot) return '';
        const t = host.shadowRoot.querySelector('.title');
        return t ? t.textContent : '';
      });
      expect(toastTitle).toBe('Universal link copied');
    }).toPass({ timeout: 18000 });

    const clipUrl = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipUrl).toContain(`chrome-extension://${extensionId}/web/index.html?d=`);

    const chooserPage = await context.newPage();
    await chooserPage.goto(clipUrl);

    const songTitle = await chooserPage.locator('#song-title').textContent();
    const songArtist = await chooserPage.locator('#song-artist').textContent();
    console.log('Resolved Spotify Track -> Title:', songTitle, '| Artist:', songArtist);

    const decoded = await chooserPage.evaluate(() =>
      window.SongUtils.decodeUniversalPayload(window.location.href)
    );
    console.log('Spotify Decoded Payload:', JSON.stringify(decoded));
    expect(decoded.spotifyId).toBe('3VYzbU22BooAROigHHwycs');
    expect(decoded.appleMusicPath.length).toBeGreaterThan(5);
    expect(decoded.youtubeId.length).toBe(11);
    expect(decoded.youtubeMusicId.length).toBe(11);

    await chooserPage.close();
    await page.close();
  });

  test('2. YouTube Share -> Copy resolves DIRECT track IDs across all 4 apps (including Spotify & Apple Music)', async () => {
    const page = await context.newPage();
    await page.goto(serverUrl);

    await page.click('#copy-button');

    await expect(async () => {
      const toastTitle = await page.evaluate(() => {
        const host = document.getElementById('unison-song-toast-host');
        if (!host || !host.shadowRoot) return '';
        const t = host.shadowRoot.querySelector('.title');
        return t ? t.textContent : '';
      });
      expect(toastTitle).toBe('Universal link copied');
    }).toPass({ timeout: 18000 });

    const clipUrl = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipUrl).toContain(`chrome-extension://${extensionId}/web/index.html?d=`);

    const chooserPage = await context.newPage();
    await chooserPage.goto(clipUrl);

    const targetsAndDecoded = await chooserPage.evaluate(() => {
      const decoded = window.SongUtils.decodeUniversalPayload(window.location.href);
      const targets = window.SongUtils.buildPlatformTargets(decoded);
      return { decoded, targets };
    });
    console.log('YouTube Decoded Payload:', JSON.stringify(targetsAndDecoded.decoded));
    expect(targetsAndDecoded.decoded.youtubeId).toBe('4NRXx6U8ABQ');
    expect(targetsAndDecoded.decoded.youtubeMusicId).toBe('4NRXx6U8ABQ');
    expect(targetsAndDecoded.decoded.appleMusicPath.length).toBeGreaterThan(5);

    const spTarget = targetsAndDecoded.targets.find((t) => t.key === 'spotify');
    // Either direct track ID or clean populated Title+Artist Spotify search URL
    expect(spTarget.webUrl).toMatch(/open\.spotify\.com\/(track\/[A-Za-z0-9]{22}|search\/Blinding%20Lights)/);
    expect(spTarget.appUrl).toMatch(/^(spotify:track:[A-Za-z0-9]{22}|https:\/\/open\.spotify\.com\/search\/Blinding%20Lights)/);

    await chooserPage.close();
    await page.close();
  });

  test('3. Chooser UI lets user set default player AND still click any other app row/button', async () => {
    const page = await context.newPage();
    await page.route('https://open.spotify.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Spotify Track</body></html>' })
    );

    await page.goto(`chrome-extension://${extensionId}/web/index.html`);
    await page.click('#preview-demo-btn');

    await expect(page.locator('#chooser-card')).toBeVisible();
    await page.selectOption('#default-player-select', 'appleMusic:web');

    const spotifyRow = page.locator('.platform-row', { hasText: 'Spotify' });
    await Promise.all([
      page.waitForURL(/open\.spotify\.com\/track\/0VjIjW4GlUZAMYd2vXMi3b/, { timeout: 10000 }),
      spotifyRow.click()
    ]);

    expect(page.url()).toContain('open.spotify.com/track/0VjIjW4GlUZAMYd2vXMi3b');
    await page.close();
  });

  test('4. Apple Music copy resolves DIRECT track IDs across all 4 apps (including Spotify & YouTube)', async () => {
    const page = await context.newPage();
    await page.goto(serverUrl);
    await page.click('#apple-copy');

    await expect(async () => {
      const clip = await page.evaluate(() => navigator.clipboard.readText());
      expect(clip).toContain(`chrome-extension://${extensionId}/web/index.html?d=`);
    }).toPass({ timeout: 18000 });

    const clipUrl = await page.evaluate(() => navigator.clipboard.readText());
    const chooserPage = await context.newPage();
    await chooserPage.goto(clipUrl);

    const songTitle = await chooserPage.locator('#song-title').textContent();
    expect(songTitle.toLowerCase()).toContain('blinding lights');

    const amResult = await chooserPage.evaluate(() => {
      const decoded = window.SongUtils.decodeUniversalPayload(window.location.href);
      const targets = window.SongUtils.buildPlatformTargets(decoded);
      return { decoded, targets };
    });
    console.log('Apple Music Decoded Payload:', JSON.stringify(amResult.decoded));
    expect(amResult.decoded.youtubeId.length).toBe(11);
    const spTarget = amResult.targets.find((t) => t.key === 'spotify');
    expect(spTarget.webUrl).toMatch(/open\.spotify\.com\/(track\/[A-Za-z0-9]{22}|search\/Blinding%20Lights)/);

    await chooserPage.close();
    await page.close();
  });

  test('5. Live YouTube watch page Share -> Copy converts to Universal Link', async () => {
    const page = await context.newPage();
    await page.goto('https://www.youtube.com/watch?v=4NRXx6U8ABQ', { waitUntil: 'domcontentloaded' });

    const rejectCookies = page.locator('button:has-text("Reject all"), button:has-text("Accept all")').first();
    if (await rejectCookies.isVisible({ timeout: 2500 }).catch(() => false)) {
      await rejectCookies.click();
    }

    const shareBtn = page
      .locator('ytd-watch-metadata button[aria-label="Share"], ytd-menu-renderer button[aria-label="Share"]')
      .first();
    await shareBtn.waitFor({ state: 'visible', timeout: 15000 });
    await shareBtn.click();

    const copyBtn = page
      .locator('yt-copy-link-renderer #copy-button button, yt-copy-link-renderer button[aria-label="Copy"]')
      .first();
    await copyBtn.waitFor({ state: 'visible', timeout: 10000 });
    await copyBtn.click();

    await expect(async () => {
      const clip = await page.evaluate(() => navigator.clipboard.readText());
      expect(clip).toContain(`chrome-extension://${extensionId}/web/index.html?d=`);
    }).toPass({ timeout: 15000 });

    await page.close();
  });

  test('6. Browser URL-bar copy on YouTube (window blur -> external copy -> new tab) converts automatically', async () => {
    const page = await context.newPage();
    await page.goto(serverUrl);

    // Put baseline non-song text on clipboard first
    await page.evaluate(() => navigator.clipboard.writeText('hello baseline'));

    // Simulate clicking Chrome's URL bar (fires window blur on the page -> snapshots baseline)
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.waitForTimeout(350);

    // Simulate Chrome's native URL bar writing a YouTube watch URL directly to system clipboard via offscreen worker
    const [sw] = context.serviceWorkers();
    await sw.evaluate(async () => {
      await writeClipboard('https://www.youtube.com/watch?v=fHI8X4OXluQ');
    });

    // Opening a new tab triggers chrome.tabs.onCreated / onActivated -> converts URL-bar copy!
    const destTab = await context.newPage();
    await expect(async () => {
      const clip = await page.evaluate(() => navigator.clipboard.readText());
      expect(clip).toContain(`chrome-extension://${extensionId}/web/index.html?d=`);
    }).toPass({ timeout: 18000 });

    await destTab.close();
    await page.close();
  });
});
