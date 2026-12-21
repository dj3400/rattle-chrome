# Installing Chrome Web Store extensions

Rattle Chrome can install an extension directly from a Chrome Web Store link or
extension ID, in addition to loading an unpacked folder. This page explains how
that works, where files go, and what does **not** work.

## Using it

1. Open `chrome://extensions/`.
2. Paste one of the following into **Chrome Web Store link or extension ID**:
   - `https://chromewebstore.google.com/detail/<slug>/<id>`
   - `https://chrome.google.com/webstore/detail/<slug>/<id>`
   - a raw 32-character extension ID (letters `a`–`p` only), optionally with
     surrounding whitespace.
3. Select **Install from Chrome Web Store** (or press Enter).
4. While the download runs, the button shows *Installing…* and is disabled.
   The inline status line reports progress, success, or the error returned by
   the browser. On success the input is cleared and the extension appears in
   the list below, where it can be searched, disabled/enabled, or removed like
   any unpacked extension. On failure the input keeps its value so it can be
   corrected and retried.

The installed extension is registered on the same persistent session
(`persist:rattle-chrome`) as unpacked extensions, so it is available to normal
browser windows, not to Incognito windows.

## How it works

Store installs are implemented in `chrome-clone/src/main/crx.js` (pure Node,
built-in modules only) and triggered by the `extensions.install-store` action
in `main.js`:

1. **Parse input** — `parseExtensionId(input)` normalises a store URL or raw ID
   to the 32-character ID, or returns `null`.
2. **Download** — `downloadCrx(id, { fetchImpl, prodVersion })` requests

   ```
   https://clients2.google.com/service/update2/crx?response=redirect&prodversion=156.0.0.0&acceptformat=crx2,crx3&x=id%3D<id>%26uc
   ```

   which is the update endpoint Chrome itself uses. Google redirects to a signed
   CRX3 (or legacy CRX2) package, typically on `redirector.gvt1.com`.
3. **Strip the header** — Electron's `session.loadExtension(dir)` only accepts
   an unpacked directory, so `parseCrxHeader(buffer)` validates the `Cr24`
   magic and version and locates the embedded ZIP payload (after the CRX3
   header, or after the CRX2 public key and signature).
4. **Extract** — `installCrxBuffer(buffer, destDir)` writes the ZIP to a
   temporary file, extracts it with Windows' bundled `tar.exe` (bsdtar) into a
   fresh per-extension directory, verifies a root `manifest.json` exists, and
   deletes the temporary ZIP. An invalid package never overwrites a working
   installation; a failed extraction is cleaned up.
5. **Load and persist** — `main.js` reads the extracted `manifest.json`, calls
   `session.loadExtension(destDir, { allowFileAccess: true })`, and records
   `{ id, name, version, description, path, enabled, loadedAt }` in the profile
   (`<userData>/profile.json` via `store.js`). Extracted packages live under
   `<userData>/extensions/<extension-id>`.

On startup, `main.js` re-loads every enabled entry whose `path` still exists,
exactly as it does for unpacked extensions. Removing a store-installed
extension unloads it and drops its profile entry; the extracted directory may
be deleted as well.

## Supported actions and result shape

- Renderer action: `bridge.action('extensions.install-store', { input })`
- `input` is the raw text from the store field (link or ID).
- The response is the usual internal-page data snapshot (`extensions`: array of
  `{ id, name, version, description, path, enabled, loadedAt }`) plus, on
  failure, `actionError` (a user-presentable message). The page shows
  `actionError` inline and leaves the typed input in place.

Typical errors surfaced through `actionError`:

| Situation | Message (approximate) |
| --- | --- |
| Unrecognised link or ID | `Invalid Chrome Web Store link or extension ID` |
| Store has no such package / HTTP error | `Chrome Web Store download failed with HTTP 404` |
| No network / DNS failure | `Could not reach the Chrome Web Store: …` |
| Response is not a CRX (e.g. an HTML error page) | `Chrome Web Store returned an invalid CRX package: …` |
| Archive has no root `manifest.json` | `Extension archive does not contain a manifest.json at its root` |
| `tar.exe` extraction failure | `Could not extract extension archive: …` |
| Electron rejects the extension | `Could not load extension: …` |

## Limitations

- **Electron supports only a subset of `chrome.*` APIs.** Electron implements
  part of the extensions API (for example `chrome.runtime`, parts of `tabs`,
  `storage`, `i18n` and `webRequest` in recent versions), but many APIs that
  store extensions rely on — `chrome.identity`, `chrome.offscreen`,
  `chrome.sidePanel`, `declarativeNetRequest` in full, `scripting` in full, and
  Chrome-specific UI surfaces — are missing or incomplete. Extensions that
  depend on them may fail to load, throw at runtime, or only partly work.
- **Manifest V3 service workers vary.** Electron 45's extension support for MV3
  service-worker backgrounds is newer and less complete than Chrome's; some
  MV3 extensions load but their background logic does not run reliably, and
  MV2-only extensions may behave differently than they did in Chrome.
- **Installs depend on the network and on Google's store.** The package is
  downloaded live from Google's CRX update endpoint; offline machines, blocked
  or filtered networks, region-restricted listings, removed extensions and
  paywalled/account-gated items will fail. No signature or publisher check is
  performed locally beyond what Google's endpoint serves — the CRX header is
  stripped, not cryptographically verified.
- **Loading is not enabling Chrome-only features.** The browser's own UI (for
  example toolbar action popups) is not implemented, so an extension may load
  and run background/content scripts without having a visible button.
- **Privileges.** Installed extensions run with whatever privileges Electron
  grants them inside the browser process's renderer and extension contexts.
  Only install extensions whose source you trust, exactly as with *Load
  unpacked*.
- **The store page itself is not a supported install path.** Use the
  `chrome://extensions/` form or copy the detail-page URL / ID into it.
- **Unpacked remains the fallback.** If a store install loads but misbehaves,
  download the extension manually, unpack it, and use *Load unpacked* to
  compare, or remove it from the list.

## Tests

`chrome-clone/test/crx.test.js` covers ID/URL parsing, update-URL encoding,
CRX2/CRX3 header parsing (including truncated and malformed inputs), ZIP
extraction, install/reinstall cleanup, manifest validation, and download error
handling. Run it from `chrome-clone/`:

```
node --test test/crx.test.js
```

The tests build synthetic stored ZIP and CRX buffers in pure JavaScript and use
the platform's `tar.exe` for extraction; no network access is required.
