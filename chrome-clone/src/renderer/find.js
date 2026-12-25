'use strict';

(() => {
  const input = document.getElementById('findInput');
  const count = document.getElementById('findCount');
  const prev = document.getElementById('findPrev');
  const next = document.getElementById('findNext');
  const close = document.getElementById('findClose');
  let result = { matches: 0, active: 0 };
  let focusedOnce = false;

  function updateCount() {
    const hasQuery = input.value.length > 0;
    if (!hasQuery) {
      count.textContent = '';
      count.classList.remove('no-results');
      return;
    }
    if (result.matches > 0) {
      count.textContent = `${result.active}/${result.matches}`;
      count.classList.remove('no-results');
    } else {
      count.textContent = '1/0';
      count.classList.add('no-results');
    }
  }

  let queryTimer = null;
  function flushQuery() {
    queryTimer = null;
    sendQuery();
  }
  function scheduleQuery() {
    if (queryTimer) clearTimeout(queryTimer);
    // Debounce find-in-page so fast typing issues one search per settled query
    // instead of one per keystroke; clearing the box still applies at once.
    if (!input.value) {
      clearTimeout(queryTimer);
      flushQuery();
      return;
    }
    queryTimer = setTimeout(flushQuery, 70);
  }

  function sendQuery() {
    window.findbar.send({ type: 'query', text: input.value });
  }

  function flushPendingQuery() {
    if (!queryTimer) return;
    clearTimeout(queryTimer);
    flushQuery();
  }

  input.addEventListener('input', scheduleQuery);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      flushPendingQuery();
      window.findbar.send({ type: event.shiftKey ? 'prev' : 'next' });
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (queryTimer) { clearTimeout(queryTimer); queryTimer = null; }
      window.findbar.send({ type: 'close' });
    } else if (event.key === 'F3') {
      event.preventDefault();
      flushPendingQuery();
      window.findbar.send({ type: event.shiftKey ? 'prev' : 'next' });
    }
  });

  prev.addEventListener('click', () => window.findbar.send({ type: 'prev' }));
  next.addEventListener('click', () => window.findbar.send({ type: 'next' }));
  close.addEventListener('click', () => {
    if (queryTimer) { clearTimeout(queryTimer); queryTimer = null; }
    window.findbar.send({ type: 'close' });
  });

  window.findbar.onOpen((message) => {
    if (!message) return;
    if (message.type === 'ui:find-open') {
      if (message.theme) document.documentElement.dataset.theme = message.theme;
      result = { matches: 0, active: 0 };
      if (message.query != null && input.value !== message.query) input.value = message.query;
      updateCount();
      focusedOnce = false;
      setTimeout(() => {
        input.focus();
        input.select();
        focusedOnce = true;
      }, 0);
    } else if (message.type === 'ui:find-result') {
      result = message.result || { matches: 0, active: 0 };
      updateCount();
    } else if (message.type === 'ui:find-theme') {
      if (message.theme) document.documentElement.dataset.theme = message.theme;
    }
  });

  // Fallback for the unusual case where focus arrives before ui:find-open.
  window.addEventListener('focus', () => {
    if (!focusedOnce) {
      focusedOnce = true;
      setTimeout(() => {
        input.focus();
        input.select();
      }, 0);
    }
  });
})();
