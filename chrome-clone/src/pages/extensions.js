'use strict';

(() => {
  const bridge = window.chromeClone;
  const P = window.Pages;
  const listEl = document.getElementById('extList');
  const searchInput = document.getElementById('extSearch');
  const loadBtn = document.getElementById('loadBtn');
  const banner = document.getElementById('extBanner');
  const bannerText = document.getElementById('extBannerText');
  const storeForm = document.getElementById('storeForm');
  const storeInput = document.getElementById('storeInput');
  const storeInstallBtn = document.getElementById('storeInstallBtn');
  const storeInstallLabel = document.getElementById('storeInstallLabel');
  const storeStatus = document.getElementById('storeStatus');

  const STORE_BUTTON_LABEL = 'Install from Chrome Web Store';

  let data = { extensions: [] };
  let query = '';
  let installingFromStore = false;

  function showBanner(text) {
    if (!text) {
      banner.hidden = true;
      bannerText.textContent = '';
      return;
    }
    bannerText.textContent = text;
    banner.hidden = false;
  }

  // Inline status line for the Chrome Web Store install form. Errors use
  // role="alert" so assistive tech announces them immediately; progress and
  // success keep role="status" (polite).
  function showStoreStatus(text, kind) {
    if (!text) {
      storeStatus.hidden = true;
      storeStatus.textContent = '';
      storeStatus.className = 'ext-store-status';
      storeStatus.setAttribute('role', 'status');
      return;
    }
    const tone = kind === 'error' ? 'error' : kind === 'success' ? 'success' : 'busy';
    storeStatus.setAttribute('role', tone === 'error' ? 'alert' : 'status');
    storeStatus.className = `ext-store-status ${tone}`;
    storeStatus.textContent = text;
    storeStatus.hidden = false;
  }

  function filtered() {
    const all = data.extensions || [];
    const q = query.trim().toLowerCase();
    if (!q) return all;
    const tokens = q.split(/\s+/).filter(Boolean);
    return all.filter((ext) => tokens.every((token) =>
      `${ext.name} ${ext.description || ''} ${ext.id}`.toLowerCase().includes(token)));
  }

  function iconButton(iconName, title, handler) {
    const button = P.el('button', 'btn icon danger');
    button.type = 'button';
    button.title = title;
    button.setAttribute('aria-label', title);
    button.innerHTML = P.icon(iconName, 18);
    button.addEventListener('click', handler);
    return button;
  }

  function render() {
    const all = data.extensions || [];
    const items = filtered();
    listEl.textContent = '';

    if (items.length === 0) {
      const empty = P.el('div', 'empty');
      empty.innerHTML = P.icon('puzzle', 56);
      if (all.length === 0) {
        empty.appendChild(P.el('h2', '', 'No extensions installed'));
        empty.appendChild(P.el('p', '', 'Extensions you install appear here. Use “Load unpacked” to choose a folder with a manifest.json file, or install from the Chrome Web Store with a link or extension ID.'));
      } else {
        empty.appendChild(P.el('h2', '', 'No extensions found'));
        empty.appendChild(P.el('p', '', 'Try a different search term.'));
      }
      listEl.appendChild(empty);
      return;
    }

    const card = P.el('div', 'card ext-card');
    for (const ext of items) {
      const row = P.el('div', 'row');
      const icon = P.el('span', 'row-icon');
      icon.innerHTML = P.icon('puzzle', 22);
      row.appendChild(icon);

      const main = P.el('div', 'row-main');
      const nameLine = P.el('div', 'ext-name-line');
      nameLine.appendChild(P.el('span', 'ext-name', ext.name || 'Unnamed extension'));
      if (ext.version) nameLine.appendChild(P.el('span', 'chip', `v${ext.version}`));
      if (!ext.enabled) nameLine.appendChild(P.el('span', 'chip', 'Disabled'));
      main.appendChild(nameLine);
      if (ext.description) main.appendChild(P.el('div', 'ext-desc', ext.description));
      main.appendChild(P.el('div', 'ext-id', `ID: ${ext.id}`));
      row.appendChild(main);

      const actions = P.el('div', 'ext-actions');
      const toggle = P.el('button', 'toggle');
      toggle.type = 'button';
      toggle.setAttribute('role', 'switch');
      toggle.setAttribute('aria-label', `${ext.enabled ? 'Disable' : 'Enable'} ${ext.name}`);
      toggle.setAttribute('aria-checked', ext.enabled ? 'true' : 'false');
      toggle.title = ext.enabled ? 'Turn off' : 'Turn on';
      toggle.addEventListener('click', async () => {
        showBanner('');
        const updated = await bridge.action('extensions.toggle', { id: ext.id });
        if (updated) {
          data = updated;
          if (updated.actionError) showBanner(updated.actionError);
          render();
        }
      });
      actions.appendChild(toggle);

      if (ext.optionsPage) {
        const options = P.el('button', 'btn', 'Options');
        options.type = 'button';
        options.title = `Open ${ext.name} settings`;
        options.setAttribute('aria-label', `Open ${ext.name} settings`);
        options.addEventListener('click', async () => {
          showBanner('');
          const updated = await bridge.action('extensions.options', { id: ext.id });
          if (updated && updated.actionError) showBanner(updated.actionError);
        });
        actions.appendChild(options);
      }

      const remove = P.el('button', 'btn icon danger');
      remove.type = 'button';
      remove.title = 'Remove extension';
      remove.setAttribute('aria-label', `Remove ${ext.name}`);
      remove.innerHTML = P.icon('trash', 18);
      remove.addEventListener('click', async () => {
        showBanner('');
        const updated = await bridge.action('extensions.remove', { id: ext.id });
        if (updated) {
          data = updated;
          render();
        }
      });
      actions.appendChild(remove);
      row.appendChild(actions);
      card.appendChild(row);
    }
    listEl.appendChild(card);
  }

  loadBtn.addEventListener('click', async () => {
    showBanner('');
    const updated = await bridge.action('extensions.load', {});
    if (updated) {
      data = updated;
      if (updated.actionError) showBanner(updated.actionError);
      render();
    }
  });

  function setStoreBusy(busy) {
    installingFromStore = busy;
    storeInstallBtn.disabled = busy;
    storeInstallLabel.textContent = busy ? 'Installing…' : STORE_BUTTON_LABEL;
    if (busy) storeInstallBtn.setAttribute('aria-busy', 'true');
    else storeInstallBtn.removeAttribute('aria-busy');
  }

  storeForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (installingFromStore) return;
    const value = storeInput.value.trim();
    if (!value) {
      showStoreStatus('Enter a Chrome Web Store link or a 32-character extension ID.', 'error');
      storeInput.focus();
      return;
    }
    setStoreBusy(true);
    showStoreStatus('Downloading and installing the extension…', 'busy');
    try {
      const updated = await bridge.action('extensions.install-store', { input: value });
      if (!updated) {
        showStoreStatus('No response from the browser. Try again.', 'error');
        return;
      }
      if (updated.actionError) {
        // Keep the typed value so the user can correct it and retry.
        if (Array.isArray(updated.extensions)) {
          data = updated;
          render();
        }
        showStoreStatus(String(updated.actionError), 'error');
        storeInput.focus();
        storeInput.select();
        return;
      }
      const before = new Set((data.extensions || []).map((ext) => ext.id));
      data = updated;
      render();
      const added = (data.extensions || []).find((ext) => !before.has(ext.id));
      storeInput.value = '';
      showStoreStatus(added && added.name ? `Extension installed: ${added.name}` : 'Extension installed.', 'success');
    } catch (error) {
      showStoreStatus(`Could not install extension: ${error && error.message ? error.message : 'unknown error'}`, 'error');
    } finally {
      setStoreBusy(false);
    }
  });

  storeInput.addEventListener('input', () => {
    if (!installingFromStore && storeStatus.classList.contains('error')) showStoreStatus('');
  });

  searchInput.addEventListener('input', P.debounce(() => {
    query = searchInput.value;
    render();
  }, 50));

  bridge.onData((message) => {
    if (!message) return;
    if (message.theme) P.setTheme(message.theme);
    if (message.data) {
      data = message.data;
      render();
    }
  });

  (async () => {
    try {
      const boot = await bridge.getBootstrap();
      P.setTheme(boot.theme);
      data = boot.data || data;
      render();
    } catch {
      render();
    }
  })();
})();
