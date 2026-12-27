'use strict';

/* Small helpers shared by Rattle Chrome's internal pages. */
(() => {
  const ICONS = {
    search: '<circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/>',
    trash: '<path d="M4.5 6.5h15M9 6.5V4.2h6v2.3M6.5 6.5l.9 13.3h9.2l.9-13.3M10 10.5v5.5M14 10.5v5.5"/>',
    close: '<path d="M6 6l12 12M18 6 6 18"/>',
    history: '<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1L3.5 8.2"/><path d="M3.5 4.2v4h4M12 7.5V12l3 1.8"/>',
    download: '<path d="M12 3.5v11m-4.2-4.2L12 14.5l4.2-4.2M4.5 19.5h15"/>',
    bookmark: '<path d="M6 4.5A1.5 1.5 0 0 1 7.5 3h9A1.5 1.5 0 0 1 18 4.5v16l-6-3.7-6 3.7v-16Z"/>',
    folder: '<path d="M3.5 6.5a1.5 1.5 0 0 1 1.5-1.5h4l2 2.2h8a1.5 1.5 0 0 1 1.5 1.5v8.8a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5V6.5Z"/>',
    settings: '<circle cx="12" cy="12" r="3.1"/><path d="M19.2 13.5a7.8 7.8 0 0 0 0-3l2-1.5-2-3.4-2.4 1a8 8 0 0 0-2.6-1.5L13.9 2h-3.8l-.3 2.6A8 8 0 0 0 7.2 6.1l-2.4-1-2 3.4 2 1.5a7.8 7.8 0 0 0 0 3l-2 1.5 2 3.4 2.4-1a8 8 0 0 0 2.6 1.5l.3 2.6h3.8l.3-2.6a8 8 0 0 0 2.6-1.5l2.4 1 2-3.4-2-1.5Z"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5"/><circle cx="12" cy="7.6" r=".9" fill="currentColor" stroke="none"/>',
    puzzle: '<path d="M9.5 4.5a2 2 0 1 1 4 0V6H18a1 1 0 0 1 1 1v4.2h-1.4a2 2 0 1 0 0 4H19V19a1 1 0 0 1-1 1h-4.2v-1.4a2 2 0 1 0-4 0V20H5.6a1 1 0 0 1-1-1v-4.2H6a2 2 0 1 0 0-4H4.6V7a1 1 0 0 1 1-1h3.9V4.5Z"/>',
    warning: '<path d="M12 3.5 2.8 19.2a.9.9 0 0 0 .8 1.3h16.8a.9.9 0 0 0 .8-1.3L12 3.5Z"/><path d="M12 9.5v4.8"/><circle cx="12" cy="17.3" r=".7" fill="currentColor" stroke="none"/>',
    refresh: '<path d="M20.5 12a8.5 8.5 0 1 1-2.49-6.01"/><path d="M20.5 4.5V10h-5.5"/>',
    external: '<path d="M14 4h6v6M20 4l-9 9M10 5H5.5A1.5 1.5 0 0 0 4 6.5v12A1.5 1.5 0 0 0 5.5 20h12a1.5 1.5 0 0 0 1.5-1.5V14"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    back: '<path d="M20 12H4m7-7-7 7 7 7"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.6 2.6 3.9 5.6 3.9 9s-1.3 6.4-3.9 9c-2.6-2.6-3.9-5.6-3.9-9S9.4 5.6 12 3Z"/>',
    account: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="9.5" r="3.1"/><path d="M5.7 18.6a7.6 7.6 0 0 1 12.6 0"/>',
    palette: '<path d="M12 3.2a8.8 8.8 0 1 0 0 17.6c1.2 0 1.8-.8 1.8-1.7 0-.8-.4-1.3-.4-2 0-.8.6-1.4 1.5-1.4h1.7a3.9 3.9 0 0 0 3.9-3.9c0-4.8-3.8-8.6-8.5-8.6Z"/><circle cx="7.7" cy="11.2" r="1.1" fill="currentColor" stroke="none"/><circle cx="10.3" cy="7.6" r="1.1" fill="currentColor" stroke="none"/><circle cx="14.5" cy="7.6" r="1.1" fill="currentColor" stroke="none"/>',
    startup: '<path d="M5 20V5.5A1.5 1.5 0 0 1 6.5 4h11A1.5 1.5 0 0 1 19 5.5V20l-7-4-7 4Z"/><path d="M9 9h6"/>',
    compass: '<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2.1 4.9-4.9 2.1 2.1-4.9 4.9-2.1Z"/>',
    shield: '<path d="M12 3 5 5.8v5.4c0 4.4 2.9 7.8 7 9.8 4.1-2 7-5.4 7-9.8V5.8L12 3Z"/><path d="m9 12 2.2 2.2L15.3 10"/>',
    reset: '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 8.8"/><path d="M4.5 4.5v4.3h4.3"/>',
    help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.3a2.6 2.6 0 1 1 3.9 2.3c-.9.5-1.4 1-1.4 2"/><circle cx="12" cy="16.7" r=".9" fill="currentColor" stroke="none"/>',
    speed: '<path d="M4 16a8 8 0 1 1 16 0"/><path d="m12 14 3.5-4.5"/><circle cx="12" cy="15" r="1.4" fill="currentColor" stroke="none"/>',
    keyboard: '<rect x="2.8" y="6" width="18.4" height="12" rx="2"/><path d="M6.5 10h1M10 10h1M13.5 10h1M17 10h.5M7 14h10"/>',
    eye: '<path d="M2.5 12s3.4-6 9.5-6 9.5 6 9.5 6-3.4 6-9.5 6-9.5-6-9.5-6Z"/><circle cx="12" cy="12" r="2.6"/>',
    folderOpen: '<path d="M3.5 8V6.5A1.5 1.5 0 0 1 5 5h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5V10"/><path d="M4.5 10h16l-1.8 8.1a1.5 1.5 0 0 1-1.5 1.2H5.2a1.5 1.5 0 0 1-1.5-1.2L4.5 10Z"/>',
    pause: '<path d="M8 5v14M16 5v14" stroke-width="2.6"/>',
    play: '<path d="M7 4.5v15l12.5-7.5L7 4.5Z" fill="currentColor" stroke="none"/>',
  };

  function icon(name, size = 20, className = '') {
    return `<svg class="ui-icon ${className}" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ICONS.info}</svg>`;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function setTheme(theme) {
    const resolved = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = resolved;
    return resolved;
  }

  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return String(url || ''); }
  }

  // ---------- Offline favicons (deterministic letter circles) ----------
  // No remote favicon service is contacted: the tone is a stable hash of the
  // hostname and the initial is its first letter. Tone classes live in pages.css.
  const LETTER_TONE_COUNT = 10;
  const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
  // "localhost:3000" / "example.com:8080/x" look scheme-like but are host:port input.
  const HOST_PORT_RE = /^(?:localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)+):\d+(?:[/?#]|$)/i;

  function hashString(value) {
    const text = String(value || '');
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  }

  function letterTone(seed) {
    return hashString(String(seed || '').toLowerCase()) % LETTER_TONE_COUNT;
  }

  function letterInitial(text) {
    const value = String(text || '').trim();
    for (const ch of value) {
      if (/[a-z0-9]/i.test(ch) || ch.charCodeAt(0) > 127) return ch.toUpperCase();
    }
    return '?';
  }

  // Validates and normalizes a URL typed into a page form. Input without a
  // scheme gets https:// (unless it is host:port). Only the schemes listed in
  // `schemes` are accepted. Returns { ok, url, scheme, hostname } or
  // { ok: false, reason: 'empty' | 'invalid' | 'scheme', scheme?, url }.
  function parseUrlInput(raw, schemes) {
    let value = String(raw == null ? '' : raw).trim();
    if (!value) return { ok: false, reason: 'empty', url: '' };
    if (!SCHEME_RE.test(value) || HOST_PORT_RE.test(value)) value = `https://${value}`;
    let parsed;
    try { parsed = new URL(value); } catch { return { ok: false, reason: 'invalid', url: value }; }
    const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
    const allowed = Array.isArray(schemes) && schemes.length ? schemes : ['http', 'https', 'file'];
    if (!allowed.includes(scheme)) return { ok: false, reason: 'scheme', scheme, url: value };
    if ((scheme === 'http' || scheme === 'https') && !parsed.hostname) return { ok: false, reason: 'invalid', url: value };
    if (scheme === 'file' && !parsed.pathname) return { ok: false, reason: 'invalid', url: value };
    return { ok: true, url: value, scheme, hostname: parsed.hostname };
  }

  // Favicon cache key: hostname without a leading www., matching main.js.
  function faviconHost(url) {
    try {
      const parsed = new URL(url);
      if (!/^https?:$/.test(parsed.protocol)) return '';
      return parsed.hostname.replace(/^www\./i, '').toLowerCase();
    } catch {
      return '';
    }
  }

  function faviconData(url, favicons) {
    if (!favicons || typeof favicons !== 'object') return '';
    const host = faviconHost(url);
    const data = host ? favicons[host] : '';
    return typeof data === 'string' && /^data:image\//i.test(data) ? data : '';
  }

  function letterIcon(url, className) {
    const host = hostOf(url);
    const wrap = el('span', `${className} letter-icon letter-tone-${letterTone(host)}`, letterInitial(host));
    wrap.setAttribute('aria-hidden', 'true');
    return wrap;
  }

  function faviconIcon(url, favicons) {
    const host = hostOf(url);
    if (!host) {
      const wrap = el('span', 'row-icon');
      wrap.innerHTML = icon('globe');
      return wrap;
    }
    const data = faviconData(url, favicons);
    if (!data) return letterIcon(url, 'row-icon');
    const wrap = el('span', 'row-icon favicon-icon');
    wrap.setAttribute('aria-hidden', 'true');
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    img.src = data;
    // A corrupt cached icon falls back to the offline letter circle.
    img.addEventListener('error', () => {
      if (wrap.isConnected) wrap.replaceWith(letterIcon(url, 'row-icon'));
    }, { once: true });
    wrap.appendChild(img);
    return wrap;
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  // Intl.DateTimeFormat construction is expensive in Blink; history builds
  // hundreds of rows per render, so cache the formatters instead of creating a
  // new one for every timestamp/day label.
  let timeFormatter = null;
  let dayFormatterWithYear = null;
  let dayFormatterNoYear = null;

  function formatTime(ts) {
    try {
      if (!timeFormatter) timeFormatter = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
      return timeFormatter.format(new Date(ts));
    } catch { return ''; }
  }

  function dayLabel(ts) {
    const date = new Date(ts);
    const today = new Date();
    const startToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    const startDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    const diffDays = Math.round((startToday - startDate) / 86400000);
    if (diffDays === 0) return 'Today';
    if (diffDays === 1) return 'Yesterday';
    try {
      if (date.getFullYear() === today.getFullYear()) {
        if (!dayFormatterNoYear) dayFormatterNoYear = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
        return dayFormatterNoYear.format(date);
      }
      if (!dayFormatterWithYear) dayFormatterWithYear = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
      return dayFormatterWithYear.format(date);
    } catch { return date.toDateString(); }
  }

  function dayKey(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  }

  function debounce(fn, ms) {
    let timer = null;
    return (...args) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => fn(...args), ms);
    };
  }

  function openLink(url, background = false) {
    const bridge = window.chromeClone;
    if (!background) {
      bridge.openUrl(url);
      return;
    }
    bridge.action('new-tab', { url, background: true }).catch(() => {});
  }

  function bindMiddleClick(element, url) {
    element.addEventListener('auxclick', (event) => {
      if (event.button !== 1) return;
      event.preventDefault();
      openLink(url, true);
    });
  }

  window.Pages = {
    icon,
    el,
    setTheme,
    hostOf,
    faviconHost,
    faviconData,
    faviconIcon,
    parseUrlInput,
    letterTone,
    letterInitial,
    formatBytes,
    formatTime,
    dayLabel,
    dayKey,
    debounce,
    openLink,
    bindMiddleClick,
  };
})();
