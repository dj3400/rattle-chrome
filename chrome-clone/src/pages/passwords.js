'use strict';

(() => {
  const bridge = window.chromeClone;
  const P = window.Pages;

  // ----- element handles -----
  const searchInput = document.getElementById('pwSearch');
  const addBtn = document.getElementById('pwAddBtn');
  const importBtn = document.getElementById('pwImportBtn');
  const importInput = document.getElementById('pwImportFile');
  const checkBtn = document.getElementById('pwCheckBtn');
  // id -> breach count, filled by an explicit on-demand check; in-memory
  // only (re-check after reloading this page).
  const compromisedIds = new Map();
  const listEl = document.getElementById('pwList');
  const declinedSection = document.getElementById('pwDeclined');
  const declinedListEl = document.getElementById('pwDeclinedList');
  const summaryEl = document.getElementById('pwSummary');
  const statusEl = document.getElementById('pwStatus');
  const statusIconEl = document.getElementById('pwStatusIcon');
  const statusTextEl = document.getElementById('pwStatusText');
  const banner = document.getElementById('pwBanner');
  const bannerIcon = document.getElementById('pwBannerIcon');
  const bannerText = document.getElementById('pwBannerText');
  const toastEl = document.getElementById('pwToast');

  const modal = document.getElementById('pwModal');
  const form = document.getElementById('pwForm');
  const modalTitle = document.getElementById('pwModalTitle');
  const siteInput = document.getElementById('pwSite');
  const usernameInput = document.getElementById('pwUsername');
  const passwordInput = document.getElementById('pwPassword');
  const revealBtn = document.getElementById('pwReveal');
  const generateBtn = document.getElementById('pwGenerate');
  const notesInput = document.getElementById('pwNotes');
  const errorEl = document.getElementById('pwError');
  const cancelBtn = document.getElementById('pwCancel');
  const saveBtn = document.getElementById('pwSave');

  const deleteModal = document.getElementById('pwDeleteModal');
  const deleteText = document.getElementById('pwDeleteText');
  const deleteError = document.getElementById('pwDeleteError');
  const deleteCancelBtn = document.getElementById('pwDeleteCancel');
  const deleteConfirmBtn = document.getElementById('pwDeleteConfirm');

  // Static copy icon (Pages.icon has no "copy" glyph).
  const COPY_ICON = '<svg class="ui-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>';
  const MASK = '••••••••••';

  // Same input heuristics as Pages.parseUrlInput: a bare host gets https://,
  // while "localhost:3000" / "example.com:8080/x" are treated as host:port.
  const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
  const HOST_PORT_RE = /^(?:localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)+):\d+(?:[/?#]|$)/i;

  // ----- state -----
  let data = { passwords: [], passwordVaultEncrypted: null, favicons: {} };
  let platform = 'win32';
  let query = '';
  let editingId = null;
  let deletingId = null;
  let saving = false;
  let removing = false;
  let modalPasswordVisible = false;
  const revealed = new Set();
  let toastTimer = null;

  // ----- small helpers -----

  function str(value) {
    return value == null ? '' : String(value);
  }

  function entries() {
    return Array.isArray(data.passwords) ? data.passwords : [];
  }

  function setData(next) {
    if (!next || typeof next !== 'object') return;
    const merged = { ...data, ...next };
    if (Array.isArray(next.passwords)) {
      merged.passwords = next.passwords.filter((entry) => entry && typeof entry === 'object');
    } else if (next.passwords === undefined) {
      merged.passwords = data.passwords;
    } else {
      merged.passwords = [];
    }
    merged.passwordVaultEncrypted = next.passwordVaultEncrypted === undefined
      ? data.passwordVaultEncrypted
      : Boolean(next.passwordVaultEncrypted);
    data = merged;
  }

  function showError(message) {
    errorEl.textContent = message;
    errorEl.hidden = false;
  }

  function clearError() {
    errorEl.textContent = '';
    errorEl.hidden = true;
  }

  function showDeleteError(message) {
    deleteError.textContent = message;
    deleteError.hidden = false;
  }

  function clearDeleteError() {
    deleteError.textContent = '';
    deleteError.hidden = true;
  }

  function showBanner(message) {
    bannerText.textContent = message;
    bannerIcon.innerHTML = P.icon('warning', 18);
    banner.hidden = false;
  }

  function clearBanner() {
    bannerText.textContent = '';
    bannerIcon.textContent = '';
    banner.hidden = true;
  }

  function toast(message) {
    if (toastTimer) clearTimeout(toastTimer);
    toastEl.textContent = message;
    toastEl.hidden = false;
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
      toastTimer = null;
    }, 2400);
  }

  function osEncryptionLabel() {
    if (platform === 'darwin') return 'macOS Keychain';
    if (platform === 'linux') return 'Linux keyring';
    return 'Windows DPAPI';
  }

  // Reduces whatever the user typed into a normalized http(s) origin plus a
  // display name (hostname without a leading "www."). Mirrors
  // normalizeOrigin()/siteFromOrigin() in src/main/password-vault.js.
  function parseSiteInput(raw) {
    let value = str(raw).trim();
    if (!value) return { ok: false, message: 'Enter a site address, for example https://example.com.' };
    if (!SCHEME_RE.test(value) || HOST_PORT_RE.test(value)) value = `https://${value}`;
    let url;
    try {
      url = new URL(value);
    } catch {
      return { ok: false, message: 'Enter a valid site address, for example https://example.com.' };
    }
    const protocol = url.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') {
      return { ok: false, message: 'Only http and https sites can be saved.' };
    }
    if (!url.hostname) {
      return { ok: false, message: 'Enter a valid site address, for example https://example.com.' };
    }
    const origin = `${protocol}//${url.host}`.toLowerCase();
    const site = url.hostname.replace(/^www\./i, '').toLowerCase() || url.host.toLowerCase();
    return { ok: true, origin, site };
  }

  function compareEntries(a, b) {
    const bySite = str(a.site).localeCompare(str(b.site), undefined, { sensitivity: 'base' });
    if (bySite !== 0) return bySite;
    const byUser = str(a.username).localeCompare(str(b.username), undefined, { sensitivity: 'base' });
    if (byUser !== 0) return byUser;
    const byOrigin = str(a.origin).localeCompare(str(b.origin));
    if (byOrigin !== 0) return byOrigin;
    return (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
  }

  function filteredEntries() {
    const sorted = entries().slice().sort(compareEntries);
    const q = query.trim().toLowerCase();
    if (!q) return sorted;
    const tokens = q.split(/\s+/).filter(Boolean);
    return sorted.filter((entry) => {
      const haystack = [entry.site, entry.username, entry.origin, entry.notes].map(str).join(' ').toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    });
  }

  // ----- rendering -----

  function renderStatus() {
    const encrypted = data.passwordVaultEncrypted;
    if (typeof encrypted !== 'boolean') {
      statusEl.hidden = true;
      return;
    }
    statusEl.hidden = false;
    statusEl.classList.toggle('warn', !encrypted);
    statusIconEl.innerHTML = P.icon(encrypted ? 'shield' : 'warning', 16);
    statusTextEl.textContent = encrypted
      ? `Encrypted with ${osEncryptionLabel()}`
      : 'Not encrypted — OS encryption unavailable';
  }

  function iconButton(iconName, title, handler, extraClass = '') {
    const button = P.el('button', `btn icon ${extraClass}`.trim());
    button.type = 'button';
    button.title = title;
    button.setAttribute('aria-label', title);
    button.innerHTML = P.icon(iconName, 18);
    button.addEventListener('click', handler);
    return button;
  }

  function buildRow(entry) {
    const id = str(entry.id);
    const origin = str(entry.origin);
    const site = str(entry.site) || origin || 'Unknown site';
    const username = str(entry.username);
    const password = str(entry.password);
    const isRevealed = revealed.has(id);

    const row = P.el('div', 'row pw-row');
    row.appendChild(P.faviconIcon(origin, data.favicons || {}));

    const main = P.el('div', 'row-main pw-row-main');
    const siteLine = P.el('div', 'pw-site-line');
    const siteEl = P.el('span', 'pw-site', site);
    siteEl.title = site;
    siteLine.appendChild(siteEl);
    if (str(entry.notes).trim()) {
      const notesChip = P.el('span', 'chip pw-notes-chip', 'Notes');
      notesChip.title = 'This password has notes. Choose Edit to view them.';
      siteLine.appendChild(notesChip);
    }
    if (compromisedIds.has(id)) {
      const chip = P.el('span', 'pw-compromised-chip', 'Compromised');
      chip.title = `This password appeared in known data breaches (${compromisedIds.get(id)} times). Change it on ${site} and update it here.`;
      siteLine.appendChild(chip);
    }
    main.appendChild(siteLine);

    const meta = P.el('div', 'row-sub pw-meta');
    const userEl = P.el('span', 'pw-user', username || 'No username');
    userEl.title = username;
    meta.appendChild(userEl);
    if (origin) {
      meta.appendChild(P.el('span', 'pw-sep', '·'));
      const originEl = P.el('span', 'pw-origin', origin);
      originEl.title = origin;
      meta.appendChild(originEl);
    }
    main.appendChild(meta);
    row.appendChild(main);

    const secret = P.el('div', 'pw-secret');
    const code = P.el('code', `pw-password${isRevealed ? ' revealed' : ''}`, isRevealed ? password : MASK);
    code.title = isRevealed ? 'Password visible' : 'Password hidden';
    code.setAttribute('aria-label', isRevealed ? `Password for ${site}, visible` : `Password for ${site}, hidden`);
    secret.appendChild(code);
    row.appendChild(secret);

    const actions = P.el('div', 'row-actions pw-actions');

    const eye = iconButton('eye', isRevealed ? 'Hide password' : 'Show password', () => {
      if (revealed.has(id)) revealed.delete(id);
      else revealed.add(id);
      render();
    }, `pw-eye-toggle${isRevealed ? ' active' : ''}`);
    eye.setAttribute('aria-pressed', isRevealed ? 'true' : 'false');
    eye.setAttribute('aria-label', `${isRevealed ? 'Hide' : 'Show'} password for ${site}`);
    eye.title = isRevealed ? 'Hide password' : 'Show password';
    actions.appendChild(eye);

    const copy = P.el('button', 'btn icon');
    copy.type = 'button';
    copy.title = 'Copy password';
    copy.setAttribute('aria-label', `Copy password for ${site}`);
    copy.innerHTML = COPY_ICON;
    copy.addEventListener('click', () => copyPassword(entry));
    actions.appendChild(copy);

    const edit = iconButton('settings', 'Edit password', () => openModal(entry));
    edit.setAttribute('aria-label', `Edit password for ${site}`);
    actions.appendChild(edit);

    const remove = iconButton('trash', 'Delete password', () => openDeleteModal(entry), 'danger');
    remove.setAttribute('aria-label', `Delete password for ${site}`);
    actions.appendChild(remove);

    row.appendChild(actions);
    return row;
  }

  function renderDeclined() {
    if (!declinedSection || !declinedListEl) return;
    const declined = Array.isArray(data.declinedSites) ? data.declinedSites : [];
    declinedSection.hidden = declined.length === 0;
    if (!declined.length) return;
    declinedListEl.textContent = '';
    const card = P.el('div', 'card pw-card');
    for (const origin of declined) {
      const row = P.el('div', 'row pw-row');
      row.appendChild(P.faviconIcon(origin, data.favicons || {}));
      const main = P.el('div', 'row-main pw-row-main');
      const originEl = P.el('span', 'pw-origin', origin);
      originEl.title = origin;
      main.appendChild(originEl);
      row.appendChild(main);
      const actions = P.el('div', 'row-actions pw-actions');
      const allowBtn = P.el('button', 'btn', 'Allow saving');
      allowBtn.type = 'button';
      allowBtn.setAttribute('aria-label', `Allow saving passwords for ${origin}`);
      allowBtn.addEventListener('click', async () => {
        try {
          const updated = await bridge.action('passwords.undecline', { origin });
          if (updated && typeof updated === 'object') {
            setData(updated);
            render();
          }
        } catch { /* ignore */ }
      });
      actions.appendChild(allowBtn);
      row.appendChild(actions);
      card.appendChild(row);
    }
    declinedListEl.appendChild(card);
  }

  function render() {
    const all = entries();
    const items = filteredEntries();
    renderStatus();
    renderDeclined();
    summaryEl.textContent = all.length
      ? `${all.length} saved ${all.length === 1 ? 'password' : 'passwords'}`
      : 'No saved passwords yet';
    listEl.textContent = '';

    if (items.length === 0) {
      const empty = P.el('div', 'empty');
      empty.innerHTML = P.icon(all.length === 0 ? 'shield' : 'search', 56);
      if (all.length === 0) {
        empty.appendChild(P.el('h2', '', 'No saved passwords'));
        empty.appendChild(P.el('p', '', 'Passwords you add are stored on this device. Choose “Add password” to save one for a site.'));
      } else {
        empty.appendChild(P.el('h2', '', 'No passwords found'));
        empty.appendChild(P.el('p', '', 'Try a different search term.'));
      }
      listEl.appendChild(empty);
      return;
    }

    const card = P.el('div', 'card pw-card');
    for (const entry of items) card.appendChild(buildRow(entry));
    listEl.appendChild(card);
  }

  // ----- clipboard -----

  async function writeClipboard(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* fall through to the legacy path */ }
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.className = 'pw-clipboard-proxy';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }

  async function copyPassword(entry) {
    clearBanner();
    const ok = await writeClipboard(str(entry.password));
    if (!ok) {
      showBanner('Couldn’t copy the password to the clipboard. Show the password and copy it manually instead.');
      return;
    }
    toast('Password copied to clipboard');
    // Best-effort "last used" stamp; a failure here does not affect the copy.
    try {
      const updated = await bridge.action('passwords.touch', { id: entry.id });
      if (updated && typeof updated === 'object' && !updated.actionError) {
        setData(updated);
        render();
      }
    } catch { /* ignore */ }
  }

  // ----- add / edit modal -----

  function setModalPasswordVisible(visible) {
    modalPasswordVisible = Boolean(visible);
    passwordInput.type = modalPasswordVisible ? 'text' : 'password';
    revealBtn.innerHTML = P.icon('eye', 18);
    revealBtn.classList.toggle('active', modalPasswordVisible);
    revealBtn.setAttribute('aria-pressed', modalPasswordVisible ? 'true' : 'false');
    revealBtn.title = modalPasswordVisible ? 'Hide password' : 'Show password';
    revealBtn.setAttribute('aria-label', modalPasswordVisible ? 'Hide password' : 'Show password');
  }

  function openModal(entry = null) {
    clearBanner();
    editingId = entry ? str(entry.id) : null;
    modalTitle.textContent = entry ? 'Edit password' : 'Add password';
    saveBtn.textContent = entry ? 'Save changes' : 'Save';
    siteInput.value = entry ? str(entry.origin) : '';
    usernameInput.value = entry ? str(entry.username) : '';
    passwordInput.value = entry ? str(entry.password) : '';
    notesInput.value = entry ? str(entry.notes) : '';
    setModalPasswordVisible(false);
    clearError();
    modal.hidden = false;
    const focusTarget = entry ? usernameInput : siteInput;
    setTimeout(() => {
      focusTarget.focus();
      if (entry && typeof focusTarget.select === 'function') focusTarget.select();
    }, 0);
  }

  function closeModal() {
    modal.hidden = true;
    editingId = null;
    clearError();
    setModalPasswordVisible(false);
    passwordInput.value = '';
  }

  revealBtn.addEventListener('click', () => setModalPasswordVisible(!modalPasswordVisible));

  // Chrome-style strong password suggestion: 20 characters drawn from
  // crypto.getRandomValues (rejection-sampled, no modulo bias), at least
  // one character from each class. Twin of generateStrongPassword() in
  // src/preload/tab-preload.js.
  function randInt(maxExclusive) {
    const limit = Math.floor(256 / maxExclusive) * maxExclusive;
    const buf = new Uint8Array(1);
    for (;;) {
      crypto.getRandomValues(buf);
      if (buf[0] < limit) return buf[0] % maxExclusive;
    }
  }

  function generateStrongPassword() {
    const sets = [
      'abcdefghjkmnpqrstuvwxyz',
      'ABCDEFGHJKLMNPQRSTUVWXYZ',
      '23456789',
      '!@#$%^&*-_=+?',
    ];
    const all = sets.join('');
    const pick = (chars) => chars[randInt(chars.length)];
    const out = sets.map(pick);
    while (out.length < 20) out.push(pick(all));
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = randInt(i + 1);
      const tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
    return out.join('');
  }

  if (generateBtn) {
    generateBtn.addEventListener('click', () => {
      clearError();
      passwordInput.value = generateStrongPassword();
      setModalPasswordVisible(true);
      passwordInput.focus();
      passwordInput.select();
      toast('Strong password suggested — review it before saving');
    });
  }
  addBtn.addEventListener('click', () => openModal());

  // ----- CSV import (Chrome/Firefox passwords export) -----
  // The file is read here and sent to main, which parses/dedupes it in the
  // vault (passwords.import-csv). A row matching an existing origin +
  // username updates that password; identical rows are skipped.
  if (importBtn && importInput) {
    importBtn.addEventListener('click', () => {
      clearBanner();
      importInput.click();
    });
    importInput.addEventListener('change', async () => {
      const file = importInput.files && importInput.files[0];
      importInput.value = ''; // allow picking the same file again later
      if (!file) return;
      if (file.size > 5000000) {
        showBanner('That file is too large to import (the limit is 5 MB).');
        return;
      }
      let text;
      try {
        text = await file.text();
      } catch {
        showBanner('Couldn’t read that file. Choose the CSV export again.');
        return;
      }
      try {
        const updated = await bridge.action('passwords.import-csv', { text });
        if (!updated || typeof updated !== 'object') {
          showBanner('Couldn’t import those passwords. Please try again.');
          return;
        }
        setData(updated);
        render();
        if (updated.actionError) {
          showBanner(str(updated.actionError));
          return;
        }
        const r = updated.actionResult || {};
        const parts = [];
        if (r.added) parts.push(`imported ${r.added}`);
        if (r.updated) parts.push(`updated ${r.updated}`);
        if (r.unchanged) parts.push(`skipped ${r.unchanged} unchanged`);
        if (r.invalid) parts.push(`skipped ${r.invalid} invalid`);
        const message = parts.length
          ? `Passwords: ${parts.join(', ')}.`
          : 'No passwords were imported from that file.';
        if (r.invalid) showBanner(message);
        else toast(message);
      } catch {
        showBanner('Couldn’t import those passwords. Please try again.');
      }
    });
  }
  cancelBtn.addEventListener('click', () => { if (!saving) closeModal(); });
  modal.addEventListener('mousedown', (event) => {
    if (event.target === modal && !saving) closeModal();
  });
  for (const input of [siteInput, usernameInput, passwordInput, notesInput]) {
    input.addEventListener('input', clearError);
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saving) return;
    clearError();

    const editing = editingId;
    const existing = editing ? entries().find((item) => item && str(item.id) === editing) || null : null;

    const parsed = parseSiteInput(siteInput.value);
    if (!parsed.ok) {
      showError(parsed.message);
      siteInput.focus();
      return;
    }
    const username = usernameInput.value.trim();
    const password = passwordInput.value;
    const notes = notesInput.value;
    if (!password) {
      showError('Enter a password.');
      passwordInput.focus();
      return;
    }

    // Keep a custom display name while editing unless the site changed.
    const site = existing && str(existing.origin) === parsed.origin && str(existing.site).trim()
      ? str(existing.site).trim()
      : parsed.site;
    const payload = { origin: parsed.origin, site, username, password, notes };

    saving = true;
    saveBtn.disabled = true;
    try {
      const updated = editing
        ? await bridge.action('passwords.update', { id: editing, patch: payload })
        : await bridge.action('passwords.add', payload);
      if (!updated || typeof updated !== 'object') {
        showError(editing
          ? 'This password no longer exists. It may have been deleted.'
          : 'Couldn’t save this password. Please try again.');
        return;
      }
      setData(updated);
      if (editing) compromisedIds.delete(editing); // password changed; stale verdict dropped
      render();
      if (updated.actionError) {
        showError(str(updated.actionError));
        return;
      }
      saving = false;
      saveBtn.disabled = false;
      closeModal();
      toast(editing ? 'Password updated' : 'Password saved');
    } catch {
      showError('Couldn’t save this password. Please try again.');
    } finally {
      saving = false;
      saveBtn.disabled = false;
    }
  });

  // ----- delete confirmation modal -----

  function openDeleteModal(entry) {
    clearBanner();
    deletingId = str(entry.id);
    const site = str(entry.site) || str(entry.origin) || 'this site';
    const username = str(entry.username);
    deleteText.textContent = `The saved password for ${site}${username ? ` (${username})` : ''} will be permanently deleted from this device. This can’t be undone.`;
    clearDeleteError();
    deleteModal.hidden = false;
    setTimeout(() => deleteCancelBtn.focus(), 0);
  }

  function closeDeleteModal() {
    deleteModal.hidden = true;
    deletingId = null;
    clearDeleteError();
  }

  deleteCancelBtn.addEventListener('click', () => { if (!removing) closeDeleteModal(); });
  deleteModal.addEventListener('mousedown', (event) => {
    if (event.target === deleteModal && !removing) closeDeleteModal();
  });

  deleteConfirmBtn.addEventListener('click', async () => {
    if (removing || !deletingId) return;
    const id = deletingId;
    clearDeleteError();
    removing = true;
    deleteConfirmBtn.disabled = true;
    try {
      const updated = await bridge.action('passwords.remove', { id });
      if (!updated || typeof updated !== 'object') {
        showDeleteError('Couldn’t delete this password. Please try again.');
        return;
      }
      setData(updated);
      revealed.delete(id);
      render();
      if (updated.actionError) {
        showDeleteError(str(updated.actionError));
        return;
      }
      removing = false;
      deleteConfirmBtn.disabled = false;
      closeDeleteModal();
      toast('Password deleted');
    } catch {
      showDeleteError('Couldn’t delete this password. Please try again.');
    } finally {
      removing = false;
      deleteConfirmBtn.disabled = false;
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!deleteModal.hidden) {
      if (!removing) closeDeleteModal();
      return;
    }
    if (!modal.hidden && !saving) closeModal();
  });

  // ----- compromised-password check -----
  // Asks main to assess every saved password via the Have I Been Pwned
  // range API (k-anonymity: only a 5-char hash prefix leaves the device).
  // Results flag rows with a "Compromised" chip until the page reloads.
  // Like Chrome's automatic password checkup, this also runs once on its
  // own when the manager opens with saved passwords (main caches verdicts
  // per session, so repeat opens are instant); the button re-runs it on
  // demand with full feedback. Auto runs stay quiet unless something is
  // actually compromised.
  let checkInFlight = false;
  async function runCompromisedCheck(auto = false) {
    if (checkInFlight) return;
    checkInFlight = true;
    clearBanner();
    let label = null;
    let previous = '';
    if (checkBtn) {
      checkBtn.disabled = true;
      label = checkBtn.querySelector('.pw-check-label');
      previous = label ? label.textContent : '';
      if (label) label.textContent = 'Checking…';
    }
    try {
      const updated = await bridge.action('passwords.breach-check', {});
      if (!updated || typeof updated !== 'object') {
        if (!auto) showBanner('Couldn’t check your passwords. Please try again.');
        return;
      }
      setData(updated);
      if (updated.actionError) {
        if (!auto) showBanner(str(updated.actionError));
        return;
      }
      const r = updated.actionResult || {};
      const list = Array.isArray(r.compromised) ? r.compromised : [];
      compromisedIds.clear();
      for (const item of list) {
        if (item && item.id) compromisedIds.set(str(item.id), Number(item.count) || 0);
      }
      render();
      const unknownNote = r.unknown ? ` ${r.unknown} couldn’t be checked (network problem).` : '';
      if (list.length) {
        const names = list.map((item) => str(item.site) || str(item.username) || 'a site').join(', ');
        showBanner(`⚠ ${list.length} compromised ${list.length === 1 ? 'password' : 'passwords'} found (${names}). Change ${list.length === 1 ? 'it' : 'them'} on the site${list.length === 1 ? '' : 's'} and update ${list.length === 1 ? 'it' : 'them'} here.${unknownNote}`);
      } else if (!auto) {
        if (entries().length === 0) {
          toast('No saved passwords to check yet');
        } else {
          toast(`No compromised passwords found (checked ${r.checked ?? entries().length}).${unknownNote}`);
        }
      }
    } catch {
      if (!auto) showBanner('Couldn’t check your passwords. Check your connection and try again.');
    } finally {
      checkInFlight = false;
      if (checkBtn) checkBtn.disabled = false;
      if (label) label.textContent = previous;
    }
  }
  if (checkBtn) {
    checkBtn.addEventListener('click', () => { void runCompromisedCheck(false); });
  }

  // ----- search + bridge wiring -----

  searchInput.addEventListener('input', P.debounce(() => {
    query = searchInput.value;
    render();
  }, 50));

  bridge.onData((message) => {
    if (!message) return;
    if (message.theme) P.setTheme(message.theme);
    if (message.data) {
      setData(message.data);
      render();
    }
  });

  (async () => {
    try {
      const boot = await bridge.getBootstrap();
      if (boot && boot.theme) P.setTheme(boot.theme);
      if (boot && typeof boot.platform === 'string' && boot.platform) platform = boot.platform;
      if (boot && boot.data) setData(boot.data);
    } catch { /* fall through and render the empty state */ }
    render();
    // Automatic checkup on open (Chrome parity): quiet unless compromised
    // passwords are found. Session-cached in main, so this is cheap on
    // repeat opens and sends only the 5-char hash prefixes.
    if (entries().length > 0) void runCompromisedCheck(true);
  })();
})();
