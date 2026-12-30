# Rattle Chrome — Threat Model

Status: honest, current-state document. It describes the security boundaries as
implemented, not aspirations. Where a control is missing, it says so. This is a
living document; it is updated with every security-relevant change.

## What Rattle Chrome is

A Windows desktop browser (Electron 45.8.2 / Chromium). Chromium owns rendering,
network and media. JavaScript/Electron owns the browser UI and orchestration.
Rattle (`browser-slice`, `rattle-browser-core`) owns state transitions via IPC.
None of these replace Chromium's sandbox or network stack.

## Assets protected

- User browsing session data: cookies, site storage, history, bookmarks, sessions.
- Credentials: password vault, AI provider keys, Chrome sync tokens.
- User identity: installed extensions, sync state, profile metadata.
- The browser process itself (a compromised tab must not become a compromised browser).

## Trust boundaries

### 1. Renderer ↔ main (per tab)

- Every tab is an isolated `WebContentsView` with `contextIsolation: true`,
  `sandbox: true`, `nodeIntegration: false`, `webSecurity: true`.
- Preloads are `sandbox: true` and expose only the minimal `contextBridge`
  surface (`tab-preload.js`, `shell-preload.js`, `extension-bridge-preload.js`).
- Pages can only talk to the shell through the allowlisted IPC protocol
  (`src/shared/protocol.js`); the shell can only talk to pages through the
  same allowlist. There is no generic `ipcRenderer.send` escape hatch.
- Internal `rattle://` pages get the privileged preload bridge; ordinary web
  content never does.

### 2. Partition isolation

- Normal windows share the persistent partition `persist:rattle-chrome`.
- Incognito windows get an in-memory partition `incognito:<windowId>` — no
  persistence, no cookies beyond the session.
- Shell, find and other UI partitions are separate (`persist:rattle-shell`,
  `persist:rattle-find`) so shell chrome never shares storage with page content.

### 3. Permission boundary

The permission handler (`ses.setPermissionRequestHandler` / `setPermissionCheckHandler`)
applies in order:

1. **Silent permissions** (fullscreen, clipboard-sanitized-write, storage-access,
   top-level-storage-access) → allowed without prompting.
2. **Default-blocked** (`notifications`, `push`) → denied without prompting —
   Chrome's quiet default.
3. **Remembered decisions** (`partition|origin|permission`) → replayed silently.
4. Otherwise → a user-facing chip; the user must explicitly allow.

Origin normalization is strict: only `http:`/`https:` origins are keyed; opaque
origins (`data:`, sandboxed frames, about:blank, `file:` handled by origin)
never share a cached decision. The permission chip shows the origin label; for
opaque requesters the label is the top-level host marked as embedded content.

Screen capture is a special case: `setDisplayMediaRequestHandler` shows an
explicit picker — a tab, window or screen the user selects — and never silently
selects a source. The choice is remembered per origin for the session.

### 4. Safe Browsing / download protection (local, not Google's API)

- A local blocklist is loaded from `<userData>/threat-list.json` and refreshed
  from the public OpenPhish feed at most every 12 h (disable with
  `RATTLE_DISABLE_THREAT_FEED=1`). The browser **never sends the URLs you visit
  to a third party** to check them — only the feed is fetched, and only when stale.
- URLs checked on tab creation, navigation, `will-navigate` and `will-redirect`.
  A hit shows the `rattle://safe-browsing/` warning before load, with
  "Back to safety" / "Continue bypass" (the bypass is session-scoped only).
- **Download protection**: executable-extension filenames (exe, msi, bat, ps1,
  dll, lnk, iso, apk, …) are downloaded to a quarantine folder first and only
  moved into Downloads if the user keeps them in the in-browser warning prompt.
  The quarantine directory is purged at startup.

**Not implemented:** Google's Safe Browsing API, content scanning of downloads
beyond executable-extension quarantine, certificate viewer.

### 5. Credentials

- Password vault: `passwords.enc`, encrypted via Electron `safeStorage` when
  available. When unavailable, the vault falls back to an unencrypted envelope
  (base64-wrapped JSON) and the UI warns the user. Entries are exposed only to
  the browser's own `rattle://` pages; ordinary pages never see them.
- AI provider keys: stored encrypted (`ai-key.enc`), same pattern.
- Chrome sync: tokens live in the store; the sync adapter refuses to reload a
  page after sync without a repair pass.

### 6. Certificates

- `certificate-error` is handled: bypass is allowed only for hosts the user
  explicitly continued past **this session** (`certificateBypassHosts`, in-memory).
  Nothing persists a bypass. There is no certificate viewer.

### 7. Extension security

- Chrome Web Store CRX3/CRX2 packages are parsed and extracted into a fresh
  directory; the unpacked directory is then loaded via `session.loadExtension()`.
- Extension folder copying is size/file-limited (`extension-files.js`).
- Extension compatibility shims and DNR bridge hooks are isolated in dedicated
  modules; extension APIs run against the allowlisted protocol, not the shell.

**Not implemented:** CRX signature verification (the signed-package integrity
check), extension process sandboxing beyond the default Electron partition,
user-configurable per-extension permission policy.

### 8. IPC and process boundaries

- The main process talks to the Rattle binary over a line-delimited stdin/stdout
  protocol (`create`/`activate`/`navigate <id> <url>`/`finish_load <id>`/`go_back`/
  `go_forward`/`close <id>`/`tab_state <id>`/`state`/bookmark/history commands).
  The binary is a separate process; the main process never trusts its output
  beyond what is parsed defensively (missing tabs → "missing", malformed lines
  → parse failure → no crash).
- The Rattle core **is** the authority for tab/navigation/bookmark/history
  state; JS consumes its replies and renders/persists from them. A counts
  tripwire (`[core] Rattle tripwire — …`) warns loudly if core and persisted
  projection diverge, but never blocks the UI. Without the binary the app
  degrades loudly (`[core] RATTLE UNAVAILABLE …`) to JS fallback ids —
  visible in logs, never silent.

## Chrome profile migration

Import from an installed Chrome profile (Settings -> Import from Google
Chrome) is user-initiated and read-only:

- Every Chrome file (Bookmarks, AccountBookmarks, Preferences, History,
  Login Data, Local State) is first copied — with SQLite sidecars — into a
  temporary snapshot directory (`chrome-snapshot.js`). Live files are never
  opened writable, and the temp copies are deleted after use. Chrome keeps
  running untouched throughout.
- Bookmarks/history/reading-list/settings flow through the same
  dedupe/cap rules as local data; history is merged by URL (max visits,
  latest time) under the 5000-entry cap and replayed into the Rattle core.
- Passwords are OFF unless the user ticks the separate opt-in. The Chrome
  v10/v11 AES-256-GCM key is unprotected locally via Windows DPAPI
  (current-user context, PowerShell `ProtectedData` over a stdin pipe);
  plaintext exists only in main-process memory and is written straight into
  the safeStorage-backed vault. Passwords are never logged, returned to a
  renderer, or included in import results. Chrome app-bound (v20) values
  cannot be decrypted outside Chrome and are counted/reported, with a
  pointer to Chrome's own password export.
- The background Chrome sync reads the profile the same way (snapshots).
  Writing Rattle bookmarks back into Chrome's bookmark file is a separate
  setting that defaults OFF; when off, sync is strictly Chrome -> Rattle.

## Known limitations (honest)

- **No Google Safe Browsing API.** Protection is a local blocklist + public
  OpenPhish feed, checked before load and quarantine for executables. It is not
  equivalent to Google's real-time, domain-level verdicts.
- **No certificate viewer or per-site certificate pinning.**
- **No CRX signature verification.** Extension integrity is not cryptographically
  verified at install time.
- **No full threat-model verification suite.** The boundaries above are
  documented; the automated tests cover permissions, downloads, vault, core
  ownership/parity and smoke flows — not an exhaustive fuzz/malformed-input matrix.
- **Unencrypted vault fallback.** If `safeStorage` is unavailable the vault
  degrades to an unencrypted envelope with a UI warning.
- **Silent permission defaults** are a Chrome-parity choice (fullscreen,
  clipboard-sanitized-write, storage-access) and are not user-overridable per site
  in the current UI.

## Reproducible checks

- `npm test` — 211/211 (unit + integration)
- `npm run smoke` — 118/118 (end-to-end flows)
- `node --test test/rattle-browser-core.test.js` — 16/16 (Rattle IPC parity)
- Ownership probe (scripted fake core) — 17/17: JS tab ids come from the core pool and JS activates the core-named close successor
- Live web-compat probe against the real binary — Wikipedia/Mozilla/GitHub/YouTube load

## Non-goals

- No claim of independent rendering-engine capability (Chromium is the renderer).
- No claim of Google-proprietary Safe Browsing or certificate services.
- No fake security features: no hardened-by-default claims beyond what is tested.
