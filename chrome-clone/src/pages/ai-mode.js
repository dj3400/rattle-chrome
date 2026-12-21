'use strict';

(() => {
  const bridge = window.chromeClone;
  const P = window.Pages;

  const setupEl = document.getElementById('aiSetup');
  const settingsToggle = document.getElementById('aiSettingsToggle');
  const providerEl = document.getElementById('aiProvider');
  const modelEl = document.getElementById('aiModel');
  const endpointEl = document.getElementById('aiEndpoint');
  const endpointHint = document.getElementById('aiEndpointHint');
  const apiKeyEl = document.getElementById('aiApiKey');
  const saveBtn = document.getElementById('aiSave');
  const clearKeyBtn = document.getElementById('aiClearKey');
  const keyStatusEl = document.getElementById('aiKeyStatus');
  const setupErrorEl = document.getElementById('aiSetupError');
  const chatEl = document.getElementById('aiChat');
  const emptyEl = document.getElementById('aiEmpty');
  const messagesEl = document.getElementById('aiMessages');
  const form = document.getElementById('aiForm');
  const input = document.getElementById('aiInput');
  const sendBtn = document.getElementById('aiSend');
  const statusEl = document.getElementById('aiStatus');

  let data = { ai: { provider: 'gemini', model: '', endpoint: '', hasKey: false, encrypted: false, encryptionAvailable: false } };
  let messages = [];
  let busy = false;

  function ai() {
    return (data && data.ai) || {};
  }

  function showSetupError(message) {
    setupErrorEl.textContent = message || '';
    setupErrorEl.hidden = !message;
  }

  function updateProviderUi() {
    const provider = providerEl.value === 'openai' ? 'openai' : 'gemini';
    endpointEl.placeholder = provider === 'openai' ? 'https://api.openai.com/v1/chat/completions' : 'https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent';
    endpointHint.textContent = provider === 'openai'
      ? '(optional — leave blank for api.openai.com; set a local or compatible server URL here)'
      : '(optional — leave blank for Google’s endpoint)';
  }

  function fillForm() {
    const config = ai();
    providerEl.value = config.provider === 'openai' ? 'openai' : 'gemini';
    modelEl.value = config.model || '';
    endpointEl.value = config.endpoint || '';
    updateProviderUi();
    refreshKeyStatus();
  }

  function refreshKeyStatus() {
    const config = ai();
    if (config.hasKey) {
      apiKeyEl.placeholder = config.encrypted ? 'Key saved (encrypted) — enter a new key to replace' : 'Key saved for this session only — enter a new key to replace';
      clearKeyBtn.hidden = false;
      keyStatusEl.textContent = config.encrypted
        ? 'API key saved and encrypted on this device.'
        : 'API key is held in memory for this session only (OS encryption unavailable).';
    } else {
      apiKeyEl.placeholder = 'Paste API key';
      clearKeyBtn.hidden = true;
      keyStatusEl.textContent = config.encryptionAvailable === false
        ? 'OS encryption is unavailable; a key would only be kept for this session.'
        : '';
    }
    if (!config.hasKey) setupEl.hidden = false;
  }

  function setSetupOpen(open) {
    setupEl.hidden = !open;
    settingsToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function scrollChat() {
    chatEl.scrollTop = chatEl.scrollHeight;
  }

  function renderMessages() {
    emptyEl.hidden = messages.length > 0;
    messagesEl.textContent = '';
    for (const message of messages) {
      const bubble = P.el('div', `ai-message ${message.role}`);
      const avatar = P.el('div', 'ai-avatar', message.role === 'user' ? 'You' : 'AI');
      const body = P.el('div', 'ai-bubble');
      body.textContent = message.content;
      bubble.append(avatar, body);
      messagesEl.appendChild(bubble);
    }
    scrollChat();
  }

  function setBusy(next, text) {
    busy = Boolean(next);
    sendBtn.disabled = busy;
    input.disabled = busy;
    statusEl.textContent = text || '';
  }

  function setInputValue(value) {
    input.value = value;
    input.focus();
  }

  providerEl.addEventListener('change', () => {
    updateProviderUi();
    if (!modelEl.value.trim() || modelEl.value.trim() === 'gemini-2.5-flash' || modelEl.value.trim() === 'gpt-4o-mini') {
      modelEl.value = providerEl.value === 'openai' ? 'gpt-4o-mini' : 'gemini-2.5-flash';
    }
  });

  settingsToggle.addEventListener('click', () => {
    setSetupOpen(setupEl.hidden);
  });

  saveBtn.addEventListener('click', async () => {
    showSetupError('');
    saveBtn.disabled = true;
    const payload = {
      provider: providerEl.value,
      model: modelEl.value.trim(),
      endpoint: endpointEl.value.trim(),
    };
    if (apiKeyEl.value.trim()) payload.apiKey = apiKeyEl.value.trim();
    try {
      const updated = await bridge.action('ai.configure', payload);
      if (!updated) {
        showSetupError('Could not save AI settings.');
        return;
      }
      data = updated;
      fillForm();
      if (updated.actionError) {
        showSetupError(updated.actionError);
        return;
      }
      apiKeyEl.value = '';
      if (ai().hasKey) setSetupOpen(false);
      statusEl.textContent = 'AI settings saved.';
    } catch {
      showSetupError('Could not save AI settings.');
    } finally {
      saveBtn.disabled = false;
    }
  });

  clearKeyBtn.addEventListener('click', async () => {
    showSetupError('');
    clearKeyBtn.disabled = true;
    try {
      const updated = await bridge.action('ai.configure', { clearKey: true });
      if (updated) data = updated;
      apiKeyEl.value = '';
      fillForm();
      setSetupOpen(true);
      statusEl.textContent = 'Saved API key removed.';
    } catch {
      showSetupError('Could not remove the saved key.');
    } finally {
      clearKeyBtn.disabled = false;
    }
  });

  for (const button of document.querySelectorAll('.ai-suggestion')) {
    button.addEventListener('click', () => setInputValue(button.dataset.prompt || ''));
  }

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      form.requestSubmit();
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    const text = input.value.trim();
    if (!text) return;
    if (!ai().hasKey) {
      setSetupOpen(true);
      showSetupError('Add an API key and save your settings before sending a message.');
      apiKeyEl.focus();
      return;
    }
    showSetupError('');
    messages.push({ role: 'user', content: text });
    setInputValue('');
    renderMessages();
    setBusy(true, 'AI Mode is thinking…');
    try {
      const updated = await bridge.action('ai.chat', { messages: messages.map((m) => ({ role: m.role, content: m.content })) });
      if (updated && updated.ai) data = updated;
      if (updated && updated.actionResult && typeof updated.actionResult.text === 'string') {
        messages.push({ role: 'assistant', content: updated.actionResult.text });
        renderMessages();
        setBusy(false, '');
      } else {
        setBusy(false, '');
        statusEl.textContent = (updated && updated.actionError) || 'The AI request failed.';
        statusEl.classList.add('error');
        return;
      }
    } catch {
      setBusy(false, '');
      statusEl.textContent = 'The AI request failed.';
      statusEl.classList.add('error');
      return;
    }
    statusEl.classList.remove('error');
  });

  bridge.onData((message) => {
    if (!message) return;
    if (message.theme) P.setTheme(message.theme);
    if (message.data) {
      data = message.data;
      refreshKeyStatus();
    }
  });

  (async () => {
    try {
      const boot = await bridge.getBootstrap();
      P.setTheme(boot.theme);
      data = { ...data, ...(boot.data || {}) };
      fillForm();
      if (ai().hasKey) setSetupOpen(false);
      else setSetupOpen(true);
    } catch {
      refreshKeyStatus();
    }
  })();
})();
