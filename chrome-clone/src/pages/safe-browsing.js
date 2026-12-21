'use strict';

(() => {
  const bridge = window.chromeClone;
  const P = window.Pages;
  const params = new URLSearchParams(window.location.search);
  const unsafeUrl = params.get('url') || '';
  const reason = params.get('reason') || 'phishing';

  const titleEl = document.getElementById('sbTitle');
  const leadEl = document.getElementById('sbLead');
  const urlEl = document.getElementById('sbUrl');
  const detailEl = document.getElementById('sbDetail');
  const footnoteEl = document.getElementById('sbFootnote');
  const backBtn = document.getElementById('sbBack');
  const continueBtn = document.getElementById('sbContinue');

  let host = 'this site';
  try { host = new URL(unsafeUrl).hostname || host; } catch { /* keep default */ }

  if (reason === 'malware') {
    titleEl.textContent = 'Dangerous site';
    leadEl.textContent = `This site (${host}) may be harmful to your device.`;
  } else {
    titleEl.textContent = 'Deceptive site ahead';
    leadEl.textContent = `Attackers on ${host} may trick you into doing something dangerous, like installing software or revealing personal information.`;
  }
  urlEl.textContent = unsafeUrl;
  detailEl.textContent = 'Safe Browsing blocked this page before it loaded. If you continue, the site may try to steal your passwords, details, or money.';

  backBtn.addEventListener('click', async () => {
    backBtn.disabled = true;
    try {
      await bridge.action('safety.back', {});
    } catch {
      backBtn.disabled = false;
    }
  });

  continueBtn.addEventListener('click', async () => {
    if (!unsafeUrl) return;
    continueBtn.disabled = true;
    try {
      const result = await bridge.action('safety.continue', { url: unsafeUrl });
      if (result && result.actionError) {
        footnoteEl.textContent = result.actionError;
        continueBtn.disabled = false;
      }
    } catch {
      footnoteEl.textContent = 'Couldn’t continue to this site.';
      continueBtn.disabled = false;
    }
  });

  (async () => {
    try {
      const boot = await bridge.getBootstrap();
      P.setTheme(boot.theme);
    } catch { /* default light theme */ }
  })();
})();
