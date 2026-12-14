# auxlink

Pass the aux across any music app. **auxlink** is a Manifest V3 browser extension paired with a zero-backend static chooser webpage that automatically converts copied song links from **Spotify, YouTube Music, Apple Music, and YouTube** into a single universal link.

When anyone opens an **auxlink** URL — even without the extension installed — they get a minimal app chooser where they can open the track in their **Desktop/Native App** or **Web Player**, and optionally set a default player for future links.

---

## Features

- **Automatic Clipboard Conversion:** Intercepts in-page `"Share → Copy Link"` buttons (`navigator.clipboard.writeText`, `clipboard.write`, `DataTransfer.setData`, `execCommand`), standard `Ctrl+C`, right-click menus, `Alt+Shift+C`, and browser URL-bar copies.
- **Direct Cross-Platform Matching (Zero API Keys):** Resolves track metadata, artwork, and cross-platform track IDs across **Spotify, YouTube Music, Apple Music, and YouTube** at copy time and packs them into a compact URL-safe `?d=` payload.
- **Zero-Backend Static Chooser (`web/`):** Decodes the `?d=` payload client-side in `0ms` with no server, database, or CORS proxy required.
- **Desktop App & Web Player Support:** Launches native desktop/mobile URIs (`spotify:track:...`, `music://...`), standalone app windows, or standard web players, with a local `"Auto-open with"` preference selector.
- **Non-Intrusive In-Page Toast:** Minimal Shadow-DOM toast with instant **Open** and **Undo** (restore original raw link) actions.

---

## Project Structure

```text
auxlink/
├── extension/              # Chrome / Edge / Brave Extension (Manifest V3)
│   ├── manifest.json
│   ├── background.js       # Service worker: cross-platform resolver, cache, shortcuts
│   ├── clipboard-hook.js   # MAIN-world programmatic clipboard hook
│   ├── content.js          # ISOLATED-world copy listener, URL-bar diff & Shadow-DOM toast
│   ├── offscreen.html      # Offscreen clipboard worker
│   ├── offscreen.js
│   ├── popup.html          # Extension popup UI & settings
│   ├── popup.css
│   ├── popup.js
│   ├── shared/
│   │   └── song-utils.js   # URL parsers, Base64URL payload codec, target link builders
│   ├── web/                # Bundled local preview copy of the chooser page
│   └── icons/
├── web/                    # Standalone static chooser page (deployable to GitHub Pages / Vercel / Netlify)
│   ├── index.html
│   ├── styles.css
│   ├── app.js
│   └── song-utils.js
└── tests/                  # Automated Playwright E2E extension tests
    └── extension.spec.js
```

---

## 1. Install the Extension Locally

1. Clone this repository:
   ```bash
   git clone https://github.com/Snehalgullapudi/Auxlink.git
   ```
2. Open `chrome://extensions` (or `edge://extensions`) in your browser.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the **`extension`** folder inside this repository.
5. Copy any song link on Spotify, YouTube Music, Apple Music, or YouTube to test immediately using the built-in local preview chooser.

---

## 2. Host the Chooser Page (So Links Work for Everyone)

By default (when **Chooser URL** is blank), the extension uses its built-in local preview page (`chrome-extension://.../web/index.html`). To generate public `https://...` links that anyone can open on any phone or computer **without** installing the extension:

### Option A — GitHub Pages (Single Repository)
1. Push this repository to GitHub.
2. Go to **Settings → Pages → Build and deployment** and deploy from branch **`main`** (`/ (root)`).
3. Your chooser page will be live at:
   `https://snehalgullapudi.github.io/Auxlink/web/`
4. Open the **auxlink** extension popup, paste that URL into **Chooser URL**, and click **Save**.

### Option B — Vercel / Netlify
1. Import this repository into Vercel or Netlify (or drag the `web/` folder onto [Netlify Drop](https://app.netlify.com/drop)).
2. Set the **Root / Publish Directory** to `web`.
3. Paste your live `https://...` URL into **Chooser URL** in the extension popup and click **Save**.

---

## 3. Running End-to-End Tests

The Playwright test suite launches Chromium with the unpacked extension loaded and verifies clipboard interception, cross-platform track resolution, live YouTube share conversion, URL-bar copy detection, and chooser UI navigation:

```bash
npm install
npx playwright install chromium
npm test
```
