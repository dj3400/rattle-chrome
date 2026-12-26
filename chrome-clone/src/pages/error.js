'use strict';

(() => {
  const bridge = window.chromeClone;
  const P = window.Pages;
  const params = new URLSearchParams(window.location.search);
  const failedUrl = params.get('url') || '';
  const code = params.get('code') || '';
  const description = params.get('description') || 'ERR_FAILED';

  const titleEl = document.getElementById('errorTitle');
  const messageEl = document.getElementById('errorMessage');
  const codeEl = document.getElementById('errorCode');
  const tipsEl = document.getElementById('errorTips');
  const tipList = document.getElementById('errorTipList');
  const reloadBtn = document.getElementById('errorReload');
  const officialBtn = document.getElementById('errorOfficialSite');
  const advancedEl = document.getElementById('errorAdvanced');
  const advancedToggle = document.getElementById('errorAdvancedToggle');
  const advancedDetails = document.getElementById('errorAdvancedDetails');
  const advancedNote = document.getElementById('errorAdvancedNote');
  const proceedBtn = document.getElementById('errorProceed');

  let host = failedUrl;
  try { host = new URL(failedUrl).hostname || failedUrl; } catch { host = failedUrl || 'This page'; }

  function describe() {
    const d = String(description).toUpperCase();
    if (d.includes('ERR_INTERNET_DISCONNECTED')) {
      return {
        title: 'No internet',
        html: 'You’re offline. Check your network connection and try again.',
        tips: ['Checking the network cables, modem, and router', 'Reconnecting to Wi-Fi', 'Running Windows Network Diagnostics'],
        code: 'ERR_INTERNET_DISCONNECTED',
      };
    }
    if (d.includes('ERR_NAME_NOT_RESOLVED')) {
      return {
        title: 'This site can’t be reached',
        html: `<strong>${escapeHtml(host)}</strong>’s server IP address could not be found.`,
        tips: ['Checking the connection', 'Checking the proxy, firewall, and DNS configuration', 'Running Windows Network Diagnostics'],
        code: d,
      };
    }
    if (d.includes('ERR_CONNECTION_REFUSED')) {
      return {
        title: 'This site can’t be reached',
        html: `<strong>${escapeHtml(host)}</strong> refused to connect.`,
        tips: ['Checking the connection', 'Checking the proxy and the firewall'],
        code: d,
      };
    }
    if (d.includes('ERR_TIMED_OUT')) {
      return {
        title: 'This site can’t be reached',
        html: `<strong>${escapeHtml(host)}</strong> took too long to respond.`,
        tips: ['Checking the connection', 'Checking the proxy and the firewall', 'Running Windows Network Diagnostics'],
        code: d,
      };
    }
    if (d.includes('ERR_CONNECTION_CLOSED') || d.includes('ERR_EMPTY_RESPONSE')) {
      return {
        title: 'This site can’t be reached',
        html: `<strong>${escapeHtml(host)}</strong> unexpectedly closed the connection.`,
        tips: ['Checking the connection', 'Checking the proxy and the firewall'],
        code: d,
      };
    }
    if (d.includes('ERR_CERT') || d.includes('ERR_SSL')) {
      return {
        title: 'Your connection is not private',
        html: `Attackers might be trying to steal your information from <strong>${escapeHtml(host)}</strong> (for example, passwords, messages, or credit cards).`,
        tips: ['Checking that your clock is set correctly', 'Checking the proxy and firewall settings'],
        code: d,
      };
    }
    if (d.includes('ERR_RENDERER_GONE')) {
      return {
        title: 'Something went wrong while displaying this webpage',
        html: `The page at <strong>${escapeHtml(host)}</strong> stopped responding. Reloading usually fixes this.`,
        tips: ['Reloading the page', 'Opening the page in a new tab'],
        code: description,
      };
    }
    if (d.includes('ERR_ABORTED')) {
      return {
        title: 'This page was interrupted',
        html: `Loading <strong>${escapeHtml(host)}</strong> was cancelled before it finished.`,
        tips: [],
        code: d,
      };
    }
    if (d.includes('ERR_FILE_NOT_FOUND')) {
      return {
        title: 'Your file couldn’t be accessed',
        html: 'It may have been moved, edited, or deleted.',
        tips: [],
        code: d,
      };
    }
    if (d.includes('ERR_UNSAFE_PORT')) {
      return {
        title: 'This site can’t be reached',
        html: `<strong>${escapeHtml(host)}</strong>’s port is restricted by the browser for security reasons.`,
        tips: ['Using a different port', 'Checking the connection'],
        code: `${d}${code ? ` (${code})` : ''}`,
      };
    }
    // Generic fallback: do not claim ERR_EMPTY_RESPONSE-style wording for
    // error codes that have no specific copy above.
    return {
      title: 'This page isn’t working',
      html: `<strong>${escapeHtml(host)}</strong> couldn’t be loaded.`,
      tips: ['Reloading the page', 'Checking the connection'],
      code: `${d}${code ? ` (${code})` : ''}`,
    };
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  const info = describe();
  document.title = info.title;
  titleEl.textContent = info.title;
  messageEl.innerHTML = info.html; // escapeHtml applied to the only interpolated value (host)
  codeEl.textContent = info.code || '';
  if (info.tips && info.tips.length) {
    tipsEl.hidden = false;
    for (const tip of info.tips) tipList.appendChild(P.el('li', '', tip));
  }

  reloadBtn.addEventListener('click', () => {
    if (failedUrl) bridge.openUrl(failedUrl);
    else bridge.openUrl('rattle://newtab/');
  });
  const detailsTextEl = document.getElementById('errorDetailsText');

  const isCertificateError = /ERR_CERT|ERR_SSL/i.test(String(description));
  // Chrome neterror shows a right-aligned "Details" button; the certificate
  // interstitial shows "Advanced" instead. Both toggle a panel below the
  // button row (proceed control only exists for certificate errors).
  advancedEl.hidden = false;
  advancedToggle.hidden = false;
  const toggleLabel = isCertificateError ? 'Advanced' : 'Details';
  advancedToggle.textContent = toggleLabel;
  advancedToggle.addEventListener('click', () => {
    const opening = advancedDetails.hidden;
    advancedDetails.hidden = !opening;
    advancedToggle.setAttribute('aria-expanded', String(opening));
    advancedToggle.textContent = opening ? `Hide ${toggleLabel.toLowerCase()}` : toggleLabel;
  });
  if (!isCertificateError) {
    detailsTextEl.hidden = false;
    detailsTextEl.textContent = `${String(description)}${code ? ` (${code})` : ''}`;
  }
  if (isCertificateError) {
    // Chrome-style certificate interstitial: hide the bypass behind "Advanced"
    // and let the user proceed explicitly for this host.
    proceedBtn.hidden = false;
    proceedBtn.textContent = `Proceed to ${host} (unsafe)`;
    const lowerHost = String(host).toLowerCase();
    const isMeltyTypo = lowerHost === 'melty.gg.chat' || lowerHost === 'www.melty.gg.chat';
    if (isMeltyTypo) {
      officialBtn.hidden = false;
      officialBtn.addEventListener('click', () => bridge.openUrl('https://melty.gg/chat'));
      advancedNote.hidden = false;
      advancedNote.textContent = 'melty.gg.chat is a different, parked domain. The official Melty site is melty.gg.';
    }
    proceedBtn.addEventListener('click', async () => {
      if (!failedUrl) return;
      proceedBtn.disabled = true;
      try {
        await bridge.action('certificate.proceed', { url: failedUrl });
      } catch {
        bridge.openUrl(failedUrl);
      } finally {
        proceedBtn.disabled = false;
      }
    });
  }

  (async () => {
    try {
      const boot = await bridge.getBootstrap();
      P.setTheme(boot.theme);
    } catch { /* default light */ }
  })();
})();
