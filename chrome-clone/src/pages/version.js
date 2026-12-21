'use strict';

(() => {
  const bridge = window.chromeClone;
  const P = window.Pages;
  const rowsEl = document.getElementById('versionRows');
  const noteEl = document.getElementById('versionNote');
  const copyBtn = document.getElementById('copyInfoBtn');
  const checkBtn = document.getElementById('checkUpdatesBtn');
  const downloadBtn = document.getElementById('downloadUpdateBtn');

  let bootInfo = null;
  let versionText = '';
  let lastUpdate = null;

  function addRow(key, value, options = {}) {
    const row = P.el('div', 'kv-row');
    row.appendChild(P.el('span', 'kv-key', key));
    const valueEl = P.el('span', `kv-value${options.mono ? ' mono' : ''}`);
    if (value instanceof Node) valueEl.appendChild(value);
    else valueEl.textContent = value == null ? '' : String(value);
    row.appendChild(valueEl);
    rowsEl.appendChild(row);
  }

  function render() {
    if (!bootInfo) return;
    const version = bootInfo.version || {};
    rowsEl.textContent = '';
    document.getElementById('appTitle').textContent = `Rattle Chrome ${version.app || ''}`.trim();

    addRow('Rattle Chrome', version.app || 'unknown');
    addRow('Chromium', version.chrome || 'unknown');
    addRow('Electron', version.electron || 'unknown');
    addRow('Node.js', version.node || 'unknown');
    addRow('V8', version.v8 || 'unknown');
    addRow('Operating system', bootInfo.platform || 'unknown');

    const core = P.el('span', '');
    if (bootInfo.coreExecutable) {
      const badge = P.el('span', 'version-badge ok', 'Available');
      core.appendChild(badge);
      core.appendChild(document.createTextNode(` ${bootInfo.coreExecutable}`));
      core.appendChild(P.el('div', 'muted', 'Built from the Rattle Rust-dialect source with rustc as a stand-in; it has not been compiled or verified by the Rattle compiler.'));
    } else {
      const badge = P.el('span', 'version-badge', 'Not built');
      core.appendChild(badge);
      core.appendChild(document.createTextNode(' The JS twin in src/shared/url.js is handling omnibox input.'));
    }
    addRow('Rattle-dialect core', core);

    addRow('User agent', version.userAgent || navigator.userAgent, { mono: true });
    addRow('Command line', (bootInfo.commandLine || []).join(' '), { mono: true });
    addRow('Profile path', bootInfo.profilePath || '', { mono: true });

    versionText = [
      `Rattle Chrome ${version.app || ''}`.trim(),
      `Chromium ${version.chrome || ''}`,
      `Electron ${version.electron || ''}`,
      `Node.js ${version.node || ''}`,
      `V8 ${version.v8 || ''}`,
      `OS ${bootInfo.platform || ''}`,
      `Rattle-dialect core: ${bootInfo.coreExecutable ? `available at ${bootInfo.coreExecutable}` : 'not built'}`,
      `User agent: ${version.userAgent || ''}`,
      `Profile path: ${bootInfo.profilePath || ''}`,
    ].join('\n');
  }

  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(versionText);
      noteEl.textContent = 'Copied version info to the clipboard.';
    } catch {
      noteEl.textContent = 'Could not access the clipboard.';
    }
    setTimeout(() => { noteEl.textContent = ''; }, 2600);
  });

  checkBtn.addEventListener('click', async () => {
    checkBtn.disabled = true;
    downloadBtn.hidden = true;
    noteEl.textContent = 'Checking for updates…';
    try {
      const updated = await bridge.action('updates.check', {});
      if (!updated) {
        noteEl.textContent = 'Could not check for updates.';
        return;
      }
      if (updated.actionError) {
        noteEl.textContent = `Update check failed: ${updated.actionError}`;
        return;
      }
      const result = updated.actionResult || {};
      if (!result.configured) {
        noteEl.textContent = 'No update feed is configured. Set settings.updateFeed in profile.json or the RATTLE_UPDATE_FEED environment variable to an update feed URL.';
        return;
      }
      if (result.available) {
        lastUpdate = result;
        downloadBtn.hidden = false;
        noteEl.textContent = `Rattle Chrome ${result.version} is available (you have ${result.currentVersion}).${result.notes ? ` ${result.notes}` : ''}`;
      } else {
        noteEl.textContent = `Rattle Chrome ${result.currentVersion} is up to date.`;
      }
    } catch {
      noteEl.textContent = 'Could not check for updates.';
    } finally {
      checkBtn.disabled = false;
    }
  });

  downloadBtn.addEventListener('click', async () => {
    if (!lastUpdate || !lastUpdate.url) return;
    downloadBtn.disabled = true;
    noteEl.textContent = `Downloading Rattle Chrome ${lastUpdate.version}…`;
    try {
      const updated = await bridge.action('updates.download', {
        url: lastUpdate.url,
        sha256: lastUpdate.sha256,
        version: lastUpdate.version,
      });
      if (!updated) {
        noteEl.textContent = 'Update download failed.';
      } else if (updated.actionError) {
        noteEl.textContent = `Update download failed: ${updated.actionError}`;
      } else {
        const result = updated.actionResult || {};
        noteEl.textContent = `Update downloaded to ${result.path || 'your Downloads folder'}. Run the installer to finish updating.`;
      }
    } catch {
      noteEl.textContent = 'Update download failed.';
    } finally {
      downloadBtn.disabled = false;
    }
  });

  (async () => {
    try {
      bootInfo = await bridge.getBootstrap();
      P.setTheme(bootInfo.theme);
      render();
    } catch {
      rowsEl.textContent = 'Version information is unavailable.';
    }
  })();
})();
