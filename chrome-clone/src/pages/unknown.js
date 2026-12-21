'use strict';

(() => {
  const bridge = window.chromeClone;
  const P = window.Pages;
  const params = new URLSearchParams(window.location.search);
  const host = params.get('host') || 'unknown';
  const message = document.getElementById('unknownMessage');
  message.textContent = `chrome://${host}/ isn’t a page built into Rattle Chrome. Check the address, or open a New Tab to keep browsing.`;
  document.getElementById('unknownHome').addEventListener('click', () => bridge.openUrl('rattle://newtab/'));

  (async () => {
    try {
      const boot = await bridge.getBootstrap();
      P.setTheme(boot.theme);
    } catch { /* default light */ }
  })();
})();
