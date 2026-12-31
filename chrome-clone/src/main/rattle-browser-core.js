'use strict';

// RattleBrowserCore: the Rattle-native browser core (browser-slice).
//
// Spawns the Rattle-compiled browser-slice binary and drives it over a
// line-delimited stdin/stdout protocol. Protocol v2: the Rattle binary is
// the in-session AUTHORITY for tab identity (id allocation), tab existence
// and window membership, per-window active-tab selection (including the
// successor chosen when the active tab closes), per-tab navigation stacks
// (index/urls/can-back/can-forward/loading/titles), and the bookmark and
// browsing-history sets. The Electron main process is an adapter: it asks
// the core to perform transitions and materializes its view (tab objects,
// renderer state, session persistence) from the replies. If the binary is
// unavailable the adapter falls back to local JS state (degraded mode,
// logged loudly as [core] RATTLE UNAVAILABLE).
//
// Protocol (one command per line, one response per line; replies are never
// empty lines — empty collections reply "none"):
//   alloc_ids <n>              -> <first id>     (monotonic, never reused)
//   window_new <id>            -> ok | exists
//   window_close <id>          -> ok | missing   (also drops the window's tabs)
//   create_tab <id> <win> <t>  -> tab-state | exists
//   create <id> <title>        -> ok              (legacy, window 0)
//   activate <id>              -> tab-state | missing
//   navigate <id> <url>        -> tab-state | missing
//   replace_url <id> <url>     -> tab-state | missing
//   finish_load <id>           -> tab-state | missing
//   go_back [id]               -> tab-state | missing
//   go_forward [id]            -> tab-state | missing
//   move_tab <id> <pos>        -> tab-state | missing (pos counts same-window tabs)
//   set_title <id> <title>     -> tab-state | missing
//   close <id>                 -> ok|<successor|none> | missing
//   seed_tab_history <id> <i> <url>... -> tab-state | missing (restore stack)
//   tab_state <id>             -> id|index|len|can_back|can_forward|loading | missing
//   tab_history <id>           -> <index>\t<url>\t... | missing
//   tab_title <id>             -> title:<title> | missing
//   tabs <window>              -> id|idx|len|canB|canF|loading|active;... | none
//   window_active <window>     -> <id|none>
//   state                      -> active=<id> tabs=<n> windows=<m> index=<i> loading=<bool>
//   bookmark_add <url> <title> -> ok | exists
//   bookmark_remove <url>      -> ok | missing
//   bookmark_has <url>         -> true | false
//   bookmark_count             -> <n>
//   bookmark_list              -> <url>|<title>;... | none
//   history_record <url> <title> -> ok | seen
//   history_seed <url> <visits> <title> -> ok   (exact counts, startup restore)
//   history_remove <url>       -> ok | missing
//   history_rename <url> <title> -> ok | missing
//   history_has <url>          -> true | false
//   history_visits <url>       -> <n>
//   history_count              -> <n>
//   history_list               -> <url>|<title>|<visits>;... | none
//   history_clear              -> ok
//   quit                       -> (exits)
//
// Tab-state lines contain no free text (titles/urls travel on their own
// commands), so they are pipe-safe.
//
// The binary is produced by the genuine Rattle compiler (v0.1.0-preview.4).
// For ownership-proof probes the executable may also be a Node .js/.mjs
// script implementing this protocol (spawned via process.execPath); the
// production path always uses the Rattle-compiled browser_slice.exe.

const { spawn } = require('node:child_process');

function oneLine(value) {
  return String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').trim();
}

function parseTabStateLine(line) {
  if (!line || line.trim() === '' || line.trim() === 'missing' || line.trim() === 'exists') return null;
  const parts = line.trim().split('|');
  if (parts.length !== 6) return null;
  return {
    id: Number(parts[0]),
    index: Number(parts[1]),
    historyLen: Number(parts[2]),
    canBack: parts[3] === 'true',
    canForward: parts[4] === 'true',
    loading: parts[5] === 'true',
  };
}

class RattleBrowserCore {
  constructor(executable) {
    this.executable = executable;
    this.process = null;
    this.buffer = '';
    this.pending = new Map(); // id -> { resolve, reject }
    this.nextId = 0;
    this._stopping = false;
    // Optional hook invoked on unexpected exit (not during destroy()). The
    // main process uses it to restart the core and rebuild its state.
    this.onExit = null;
  }

  isRunning() {
    return Boolean(this.process);
  }

  start() {
    if (this.process) return;
    const scriptExecutable = /\.(?:js|mjs|cjs)$/i.test(String(this.executable || ''));
    this.process = scriptExecutable
      // Script cores run under the host executable: when that is Electron
      // (the packaged app) the child must be forced into Node mode or it
      // would try to open the script as an Electron app instead.
      ? spawn(process.execPath, [this.executable, 'ipc'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
      : spawn(this.executable, ['ipc'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    this.process.stdout.on('data', (chunk) => {
      this.buffer += chunk.toString();
      this.processBuffer();
    });
    this.process.stderr.on('data', (chunk) => {
      const text = chunk.toString().trim();
      if (text) console.warn('[rattle-browser-core]', text);
    });
    this.process.on('exit', (code, signal) => {
      console.warn('[rattle-browser-core] exited (code', code, 'signal', signal, ')');
      this.process = null;
      // Resolve any pending commands with an error.
      for (const [id, entry] of this.pending) {
        entry.reject(new Error('Rattle browser core exited'));
        this.pending.delete(id);
      }
      if (!this._stopping && typeof this.onExit === 'function') {
        try { this.onExit(code, signal); } catch { /* ignore */ }
      }
    });
    this.process.on('error', (error) => {
      console.warn('[rattle-browser-core] spawn error:', error.message);
      this.process = null;
      for (const [id, entry] of this.pending) {
        entry.reject(error);
        this.pending.delete(id);
      }
    });
  }

  processBuffer() {
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      // Resolve the oldest pending command (the protocol is synchronous).
      const oldest = this.pending.keys().next();
      if (oldest.done) continue;
      const entry = this.pending.get(oldest.value);
      this.pending.delete(oldest.value);
      entry.resolve(line);
    }
  }

  send(command) {
    return new Promise((resolve, reject) => {
      if (!this.process || this._stopping) {
        reject(new Error('Rattle browser core not running'));
        return;
      }
      const id = ++this.nextId;
      this.pending.set(id, { resolve, reject });
      try {
        this.process.stdin.write(oneLine(command) + '\n');
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  //All commands in one pipe write. Boot seeding used to fire one
  // stdin.write per bookmark/history entry (~1ms each on Windows:
  // 8400 entries = ~8s of blocked startup). The core is strictly
  // sequential, so one batched write preserves order and semantics
  // while collapsing the write overhead. Replies still resolve in
  // FIFO order via the shared pending queue. Resolves with the reply
  // lines (errors reject the whole batch, matching Promise.all).
  sendBatch(commands) {
    const list = (Array.isArray(commands) ? commands : []).map((c) => String(c || '').trim()).filter(Boolean);
    if (!list.length) return Promise.resolve([]);
    if (!this.process || this._stopping) return Promise.reject(new Error('Rattle browser core not running'));
    const replies = list.map(() => new Promise((resolve, reject) => {
      this.pending.set(++this.nextId, { resolve, reject });
    }));
    try {
      this.process.stdin.write(list.map((c) => oneLine(c)).join('\n') + '\n');
    } catch (error) {
      // Writes are queued in order; a synchronous throw here means the
      // pipe is broken — pending entries reject on process exit/error.
      return Promise.reject(error);
    }
    return Promise.all(replies);
  }

  // --- id allocation (Rattle owns tab identity) ---

  async allocIds(n) {
    const line = await this.send(`alloc_ids ${Math.max(0, Math.floor(Number(n) || 0))}`);
    const first = Number(line);
    return Number.isFinite(first) ? first : null;
  }

  // --- windows ---

  async windowNew(id) {
    return this.send(`window_new ${id}`);
  }

  async windowClose(id) {
    return this.send(`window_close ${id}`);
  }

  async windowActive(windowId) {
    const line = await this.send(`window_active ${windowId}`);
    const trimmed = String(line || '').trim();
    if (trimmed === 'none' || trimmed === 'missing') return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }

  // --- tabs (mutation replies are parsed tab-state lines, or null) ---

  async createTab(id, windowId, title) {
    return parseTabStateLine(await this.send(`create_tab ${id} ${windowId} ${oneLine(title)}`.trimEnd()));
  }

  async activateTab(id) {
    return parseTabStateLine(await this.send(`activate ${id}`));
  }

  async navigate(id, url) {
    return parseTabStateLine(await this.send(`navigate ${id} ${oneLine(url)}`));
  }

  async replaceUrl(id, url) {
    return parseTabStateLine(await this.send(`replace_url ${id} ${oneLine(url)}`));
  }

  async finishLoad(id) {
    return parseTabStateLine(await this.send(`finish_load ${id}`));
  }

  async goBack(id) {
    return parseTabStateLine(await this.send(id != null ? `go_back ${id}` : 'go_back'));
  }

  async goForward(id) {
    return parseTabStateLine(await this.send(id != null ? `go_forward ${id}` : 'go_forward'));
  }

  async moveTab(id, pos) {
    return parseTabStateLine(await this.send(`move_tab ${id} ${Math.max(0, Math.floor(Number(pos) || 0))}`));
  }

  async setTitle(id, title) {
    return parseTabStateLine(await this.send(`set_title ${id} ${oneLine(title)}`.trimEnd()));
  }

  async closeTab(id) {
    return this.parseCloseResult(await this.send(`close ${id}`));
  }

  async seedTabHistory(id, urls, index) {
    const list = (Array.isArray(urls) ? urls : []).map((u) => oneLine(u)).filter(Boolean);
    const at = Math.max(0, Math.floor(Number(index) || 0));
    return parseTabStateLine(await this.send(`seed_tab_history ${id} ${at} ${list.join(' ')}`.trimEnd()));
  }

  async tabState(id) {
    return this.send(`tab_state ${id}`);
  }

  async tabStateParsed(id) {
    return parseTabStateLine(await this.tabState(id));
  }

  async tabsInWindow(windowId) {
    return this.parseTabList(await this.send(`tabs ${windowId}`));
  }

  async tabHistory(id) {
    return this.parseTabHistory(await this.send(`tab_history ${id}`));
  }

  async tabTitle(id) {
    return this.parseTabTitle(await this.send(`tab_title ${id}`));
  }

  async state() {
    return this.send('state');
  }

  // --- bookmarks ---

  async addBookmark(url, title) {
    return this.send(`bookmark_add ${oneLine(url)} ${oneLine(title)}`.trimEnd());
  }

  async removeBookmark(url) {
    return this.send(`bookmark_remove ${oneLine(url)}`);
  }

  async hasBookmark(url) {
    return this.send(`bookmark_has ${oneLine(url)}`);
  }

  async bookmarkCount() {
    return this.send('bookmark_count');
  }

  async bookmarkList() {
    return this.send('bookmark_list');
  }

  // --- history ---

  async recordHistory(url, title) {
    return this.send(`history_record ${oneLine(url)} ${oneLine(title)}`.trimEnd());
  }

  // Batched boot seed: one pipe write for the whole bookmark+history
  // projection instead of one round-trip per entry (see sendBatch).
  async seedCollections(bookmarks, history) {
    const commands = [];
    for (const b of (Array.isArray(bookmarks) ? bookmarks : [])) {
      if (!b || !b.url) continue;
      commands.push(`bookmark_add ${oneLine(b.url)} ${oneLine(b.title || '')}`.trimEnd());
    }
    for (const h of (Array.isArray(history) ? history : [])) {
      if (!h || !h.url) continue;
      const count = Math.max(1, Math.floor(Number(h.visitCount) || 1));
      commands.push(`history_seed ${oneLine(h.url)} ${count} ${oneLine(h.title || '')}`.trimEnd());
    }
    return this.sendBatch(commands);
  }

  async seedHistory(url, title, visits) {
    const count = Math.max(1, Math.floor(Number(visits) || 1));
    return this.send(`history_seed ${oneLine(url)} ${count} ${oneLine(title)}`.trimEnd());
  }

  async removeHistory(url) {
    return this.send(`history_remove ${oneLine(url)}`);
  }

  async renameHistory(url, title) {
    return this.send(`history_rename ${oneLine(url)} ${oneLine(title)}`.trimEnd());
  }

  async hasHistory(url) {
    return this.send(`history_has ${oneLine(url)}`);
  }

  async historyVisits(url) {
    return this.send(`history_visits ${oneLine(url)}`);
  }

  async historyCount() {
    return this.send('history_count');
  }

  async historyList() {
    return this.send('history_list');
  }

  async clearHistory() {
    return this.send('history_clear');
  }

  // --- parsers ---

  parseTabState(line) {
    return parseTabStateLine(line);
  }

  parseCloseResult(line) {
    // ok|<successor|none> | missing. A non-null successor means the closed
    // tab was its window's active tab and the named tab must be activated.
    const text = String(line || '').trim();
    if (text === 'missing') return { removed: false, successor: null };
    if (text === 'ok|none' || text === 'ok') return { removed: true, successor: null };
    if (text.startsWith('ok|')) {
      const n = Number(text.slice(3));
      return { removed: true, successor: Number.isFinite(n) ? n : null };
    }
    return { removed: false, successor: null };
  }

  parseTabList(line) {
    // id|idx|len|canB|canF|loading|active;... | none
    const text = String(line || '').trim();
    if (!text || text === 'none' || text === 'missing') return [];
    const out = [];
    for (const entry of text.split(';')) {
      const parts = entry.split('|');
      if (parts.length !== 7) continue;
      out.push({
        id: Number(parts[0]),
        index: Number(parts[1]),
        historyLen: Number(parts[2]),
        canBack: parts[3] === 'true',
        canForward: parts[4] === 'true',
        loading: parts[5] === 'true',
        active: parts[6] === 'true',
      });
    }
    return out;
  }

  parseTabHistory(line) {
    // <index>\t<url>\t<url>... | missing
    const text = String(line || '').replace(/\r$/, '');
    if (!text.trim() || text.trim() === 'missing') return null;
    const parts = text.split('\t');
    const index = Number(parts[0]);
    return { index: Number.isFinite(index) ? index : 0, urls: parts.slice(1) };
  }

  parseTabTitle(line) {
    const text = String(line || '');
    if (text.trim() === 'missing') return null;
    return text.startsWith('title:') ? text.slice('title:'.length) : text;
  }

  parseHistoryList(line) {
    // url|title|visits;url|title|visits;... | none — the Rattle-held history
    // set; the store file stays the persisted projection of it.
    const text = String(line || '').trim();
    if (!text || text === 'none') return [];
    return text.split(';').map((entry) => {
      const first = entry.indexOf('|');
      if (first < 0) return { url: entry, title: '', visits: 0 };
      const second = entry.indexOf('|', first + 1);
      if (second < 0) return { url: entry.slice(0, first), title: entry.slice(first + 1), visits: 0 };
      return {
        url: entry.slice(0, first),
        title: entry.slice(first + 1, second),
        visits: Number(entry.slice(second + 1)) || 0,
      };
    });
  }

  parseBookmarkList(line) {
    // url|title;url|title;... | none
    const text = String(line || '').trim();
    if (!text || text === 'none') return [];
    return text.split(';').map((entry) => {
      const pipe = entry.indexOf('|');
      if (pipe < 0) return { url: entry, title: '' };
      return { url: entry.slice(0, pipe), title: entry.slice(pipe + 1) };
    });
  }

  parseState(line) {
    // active=<id> tabs=<n> windows=<m> index=<i> loading=<bool>
    const out = { active: null, tabs: 0, windows: 0, index: null, loading: false };
    if (!line) return out;
    for (const field of String(line).split(' ')) {
      const eq = field.indexOf('=');
      if (eq < 0) continue;
      const key = field.slice(0, eq);
      const value = field.slice(eq + 1);
      if (key === 'active') out.active = value === 'none' ? null : Number(value);
      else if (key === 'tabs') out.tabs = Number(value);
      else if (key === 'windows') out.windows = Number(value);
      else if (key === 'index') out.index = value === 'none' ? null : Number(value);
      else if (key === 'loading') out.loading = value === 'true';
    }
    return out;
  }

  async quit() {
    this._stopping = true;
    try { await this.send('quit'); } catch { /* ignore */ }
    try { this.process.kill(); } catch { /* ignore */ }
    this.process = null;
  }

  destroy() {
    this._stopping = true;
    try { this.process && this.process.kill(); } catch { /* ignore */ }
    this.process = null;
  }
}

// TabIdPool: reserves blocks of tab ids from the Rattle core (alloc_ids)
// and hands them out synchronously. The main process must be able to mint
// a tab id inside synchronous createTab() callers, so allocation is a
// pre-reserved pool; the core remains the allocator of record (ids are
// monotonic and never reused within a session). alloc() returns null when
// the pool is exhausted or no core is attached — the caller then uses its
// degraded fallback (and says so loudly).
class TabIdPool {
  constructor(core = null) {
    this.core = core;
    this.queue = [];
    this.head = 0;
  }

  attach(core) {
    this.core = core;
  }

  // Drop every pooled id (they belong to a dead core instance) and point
  // the pool at a fresh core. Used by core-crash recovery.
  reset(core) {
    this.core = core || null;
    this.queue = [];
    this.head = 0;
  }

  available() {
    return this.queue.length - this.head;
  }

  alloc() {
    if (this.head >= this.queue.length) return null;
    const id = this.queue[this.head];
    this.head += 1;
    if (this.head >= 1024 && this.head * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }
    return id;
  }

  async refill(count = 256) {
    if (!this.core || typeof this.core.isRunning !== 'function' || !this.core.isRunning()) return 0;
    const first = await this.core.allocIds(count);
    if (first == null || !Number.isFinite(first)) return 0;
    const n = Math.max(0, Math.floor(Number(count) || 0));
    for (let i = 0; i < n; i += 1) this.queue.push(first + i);
    return n;
  }
}

module.exports = { RattleBrowserCore, TabIdPool, parseTabStateLine };
