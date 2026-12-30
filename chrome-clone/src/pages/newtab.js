'use strict';

(() => {
  const bridge = window.chromeClone;
  const P = window.Pages;
  const logo = document.getElementById('ntpLogo');
  const form = document.getElementById('ntpSearchForm');
  const input = document.getElementById('ntpSearchInput');
  const shortcuts = document.getElementById('ntpShortcuts');
  const linkGmail = document.getElementById('linkGmail');
  const linkImages = document.getElementById('linkImages');
  const appsBtn = document.getElementById('appsBtn');
  const appsPanel = document.getElementById('appsPanel');
  const customizeBtn = document.getElementById('customizeBtn');
  const dialog = document.getElementById('shortcutDialog');
  const shortcutForm = document.getElementById('shortcutForm');
  const shortcutName = document.getElementById('shortcutName');
  const shortcutUrl = document.getElementById('shortcutUrl');
  const shortcutCancel = document.getElementById('shortcutCancel');
  const shortcutError = document.getElementById('shortcutError');

  const SHORTCUT_SCHEMES = ['http', 'https'];

  let data = { shortcuts: [] };
  let theme = 'light';

  function showShortcutError(message) {
    shortcutError.textContent = message;
    shortcutError.hidden = false;
  }

  function clearShortcutError() {
    shortcutError.textContent = '';
    shortcutError.hidden = true;
  }

  function shortcutErrorMessage(result) {
    if (result.reason === 'empty') return 'Enter a URL for the shortcut.';
    if (result.reason === 'scheme') {
      return `Links starting with “${result.scheme}:” aren’t supported. Use an http:// or https:// link.`;
    }
    return 'Enter a valid URL, for example https://wikipedia.org.';
  }

  function applyTheme(nextTheme) {
    theme = nextTheme === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    logo.src = theme === 'dark'
      ? 'rattle://assets/googlelogo_light_272x92dp.png'
      : 'rattle://assets/googlelogo_color_272x92dp.png';
  }

  function openUrl(url) {
    bridge.openUrl(url);
  }

  const requestedFavicons = new Set();

  function requestMissingFavicons() {
    if (!bridge.action) return;
    const urls = [];
    for (const item of data.shortcuts || []) {
      const host = P.faviconHost(item.url);
      if (!host || requestedFavicons.has(host) || P.faviconData(item.url, data.favicons)) continue;
      requestedFavicons.add(host);
      urls.push(item.url);
    }
    if (urls.length) bridge.action('favicons.ensure', { urls }).catch(() => {});
  }

  function shortcutGlyph(shortcut) {
    if (/chromewebstore\.google\.com/i.test(shortcut.url)) {
      const img = document.createElement('img');
      img.src = 'rattle://assets/webstore.svg';
      img.alt = '';
      return img;
    }
    const dataUrl = P.faviconData(shortcut.url, data.favicons);
    if (dataUrl) {
      const img = document.createElement('img');
      img.src = dataUrl;
      img.alt = '';
      img.draggable = false;
      img.addEventListener('error', () => {
        if (img.isConnected) img.replaceWith(shortcutLetter(shortcut));
      }, { once: true });
      return img;
    }
    return shortcutLetter(shortcut);
  }

  function shortcutLetter(shortcut) {
    // Offline letter fallback: deterministic colour from the hostname.
    const host = P.hostOf(shortcut.url);
    const label = host || shortcut.title || shortcut.url || '?';
    const letter = document.createElement('span');
    letter.className = `ntp-shortcut-letter letter-icon letter-tone-${P.letterTone(host || label)}`;
    letter.textContent = P.letterInitial(label);
    letter.setAttribute('aria-hidden', 'true');
    return letter;
  }

  function renderShortcuts() {
    requestMissingFavicons();
    shortcuts.textContent = '';
    const list = Array.isArray(data.shortcuts) ? data.shortcuts : [];
    for (const shortcut of list) {
      const tile = document.createElement('button');
      tile.type = 'button';
      tile.className = 'ntp-shortcut';
      tile.title = shortcut.url;
      const circle = document.createElement('span');
      circle.className = 'ntp-shortcut-circle';
      circle.appendChild(shortcutGlyph(shortcut));
      tile.appendChild(circle);
      const label = document.createElement('span');
      label.className = 'ntp-shortcut-label';
      label.textContent = shortcut.title || shortcut.url;
      tile.appendChild(label);
      tile.addEventListener('click', () => openUrl(shortcut.url));
      P.bindMiddleClick(tile, shortcut.url);
      shortcuts.appendChild(tile);
    }

    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'ntp-shortcut';
    add.title = 'Add shortcut';
    const addCircle = document.createElement('span');
    addCircle.className = 'ntp-shortcut-circle add';
    addCircle.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
    add.appendChild(addCircle);
    const addLabel = document.createElement('span');
    addLabel.className = 'ntp-shortcut-label';
    addLabel.textContent = 'Add shortcut';
    add.appendChild(addLabel);
    add.addEventListener('click', () => {
      shortcutName.value = '';
      shortcutUrl.value = '';
      clearShortcutError();
      dialog.showModal();
      setTimeout(() => shortcutName.focus(), 0);
    });
    shortcuts.appendChild(add);
  }

  function setAppsOpen(open) {
    appsPanel.hidden = !open;
    appsBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const query = input.value.trim();
    if (!query) return;
    bridge.action('navigate', { input: query });
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      input.value = '';
      input.blur();
    }
  });

  linkGmail.addEventListener('click', () => openUrl('https://mail.google.com/'));
  linkImages.addEventListener('click', () => openUrl('https://images.google.com/'));
  P.bindMiddleClick(linkGmail, 'https://mail.google.com/');
  P.bindMiddleClick(linkImages, 'https://images.google.com/');

  appsBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    setAppsOpen(appsPanel.hidden);
  });

  appsPanel.addEventListener('click', (event) => {
    const tile = event.target.closest('.app-tile');
    if (tile && tile.dataset.url) {
      setAppsOpen(false);
      openUrl(tile.dataset.url);
    }
  });

  appsPanel.addEventListener('auxclick', (event) => {
    if (event.button !== 1) return;
    const tile = event.target.closest('.app-tile');
    if (!tile || !tile.dataset.url) return;
    event.preventDefault();
    setAppsOpen(false);
    P.openLink(tile.dataset.url, true);
  });

  document.addEventListener('click', (event) => {
    if (!appsPanel.hidden && !appsPanel.contains(event.target) && !appsBtn.contains(event.target)) {
      setAppsOpen(false);
    }
  });

  customizeBtn.addEventListener('click', () => openUrl('rattle://settings/'));

  // Voice search: use the platform SpeechRecognition when this Chromium
  // build provides it (Chrome's server-based recognition needs Google's
  // embedded API key, which this runtime may not include). Any failure
  // surfaces a plain-language note instead of silently doing nothing.
  const micBtn = document.getElementById('ntpMic');
  let recognition = null;
  function micNote(text, ms = 3500) {
    const previous = input.placeholder;
    input.placeholder = text;
    input.focus();
    setTimeout(() => { if (input.placeholder === text) input.placeholder = previous; }, ms);
  }
  micBtn.addEventListener('click', () => {
    const Ctor = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Ctor) {
      micNote('Voice search is not available in this browser.');
      return;
    }
    if (recognition) {
      try { recognition.abort(); } catch { /* ignore */ }
      recognition = null;
      micBtn.classList.remove('listening');
      return;
    }
    try {
      recognition = new Ctor();
      recognition.lang = document.documentElement.lang || 'en-US';
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;
      recognition.onresult = (event) => {
        let transcript = '';
        let finalText = '';
        for (const result of event.results) {
          const text = result[0] && result[0].transcript ? result[0].transcript : '';
          transcript += text;
          if (result.isFinal) finalText += text;
        }
        if (transcript) input.value = transcript;
        if (finalText.trim()) {
          form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        }
      };
      recognition.onerror = (event) => {
        micBtn.classList.remove('listening');
        recognition = null;
        const reason = event.error === 'not-allowed' || event.error === 'service-not-allowed'
          ? 'Microphone access was denied for voice search.'
          : 'Voice search is not available right now.';
        micNote(reason);
      };
      recognition.onend = () => {
        micBtn.classList.remove('listening');
        recognition = null;
      };
      micBtn.classList.add('listening');
      micNote('Listening…', 8000);
      recognition.start();
    } catch {
      recognition = null;
      micBtn.classList.remove('listening');
      micNote('Voice search is not available in this browser.');
    }
  });
  document.getElementById('ntpLens').addEventListener('click', () => {
    P.openLink('https://lens.google.com/', false);
  });

  shortcutCancel.addEventListener('click', () => {
    clearShortcutError();
    dialog.close();
  });
  shortcutName.addEventListener('input', clearShortcutError);
  shortcutUrl.addEventListener('input', clearShortcutError);

  shortcutForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearShortcutError();
    const result = P.parseUrlInput(shortcutUrl.value, SHORTCUT_SCHEMES);
    if (!result.ok) {
      showShortcutError(shortcutErrorMessage(result));
      shortcutUrl.focus();
      return;
    }
    const value = result.url;
    const title = shortcutName.value.trim() || P.hostOf(value) || value;
    try {
      const updated = await bridge.action('shortcuts.add', { title, url: value });
      if (updated) {
        data = updated;
        renderShortcuts();
      }
      dialog.close();
    } catch {
      // Keep the dialog open so the user can correct the URL.
      showShortcutError('Couldn’t add this shortcut. Check the URL and try again.');
    }
  });

  bridge.onData((message) => {
    if (!message) return;
    if (message.theme) applyTheme(message.theme);
    if (message.data) {
      data = message.data;
      renderShortcuts();
    }
  });

  (async () => {
    try {
      const boot = await bridge.getBootstrap();
      applyTheme(boot.theme);
      data = boot.data || { shortcuts: [] };
      renderShortcuts();
    } catch {
      renderShortcuts();
    }
  })();
})();
