'use strict';

// RattleBrowserCore: the Rattle-native browser core (browser-slice).
//
// Spawns the Rattle-compiled browser-slice binary and drives it over a
// line-delimited stdin/stdout protocol. The Rattle binary tracks a parallel
// in-session mirror of Tab/Browser state transitions (tab creation, active-tab
// selection, navigation, loading state, back/forward stepping) and of
// session-scoped bookmark state (add/remove/has/count/list) and browsing-history
// state (record/has/visits/count/list/clear). The Electron main process sends
// these transitions via _trackInRattle; JS remains the runtime authority for
// rendering and persistence until the migration completes.
//
// Protocol (one command per line, one response per line):
//   create <id> <title>  -> ok
//   activate <id>        -> ok
//   navigate <id> <url>  -> ok | missing
//   finish_load <id>      -> ok | missing
//   go_back              -> ok            (active tab)
//   go_back <id>         -> ok | missing  (per-tab)
//   go_forward           -> ok            (active tab)
//   go_forward <id>      -> ok | missing  (per-tab)
//   close <id>           -> ok | missing
//   tab_state <id>       -> id|index|len|can_back|can_forward|loading | missing
//   state                -> active=<id> tabs=<n> index=<i> loading=<bool>
//   bookmark_add <url> <title> -> ok | exists
//   bookmark_remove <url>      -> ok | missing
//   bookmark_has <url>         -> true | false
//   bookmark_count             -> <n>
//   bookmark_list              -> <url>|<title>;<url>|<title>;...
//   history_record <url> <title> -> ok | seen
//   history_has <url>          -> true | false
//   history_visits <url>       -> <n>
//   history_count              -> <n>
//   history_list               -> <url>|<title>|<visits>;<url>|<title>|<visits>;...
//   history_clear              -> ok
//   quit                     -> (exits)
//
// The binary is produced by the genuine Rattle compiler (v0.1.0-preview.4).

const { spawn } = require('node:child_process');

class RattleBrowserCore {
  constructor(executable) {
    this.executable = executable;
    this.process = null;
    this.buffer = '';
    this.pending = new Map(); // id -> { resolve, reject }
    this.nextId = 0;
    this._stopping = false;
  }

  isRunning() {
    return Boolean(this.process);
  }

  start() {
    if (this.process) return;
    this.process = spawn(this.executable, ['ipc'], {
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
        this.process.stdin.write(command + '\n');
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async createTab(id, title) {
    return this.send(`create ${id} ${title}`);
  }

  async activateTab(id) {
    return this.send(`activate ${id}`);
  }

  async navigate(id, url) {
    return this.send(`navigate ${id} ${url}`);
  }


  async finishLoad(id) {
    return this.send(`finish_load ${id}`);
  }

  async goBack(id) {
    return this.send(id != null ? `go_back ${id}` : 'go_back');
  }

  async goForward(id) {
    return this.send(id != null ? `go_forward ${id}` : 'go_forward');
  }

  async closeTab(id) {
    return this.send(`close ${id}`);
  }

  async tabState(id) {
    return this.send(`tab_state ${id}`);
  }

  async state() {
    return this.send('state');
  }

  async addBookmark(url, title) {
    return this.send(`bookmark_add ${url} ${title || ''}`.trimEnd());
  }

  async removeBookmark(url) {
    return this.send(`bookmark_remove ${url}`);
  }

  async hasBookmark(url) {
    return this.send(`bookmark_has ${url}`);
  }

  async bookmarkCount() {
    return this.send('bookmark_count');
  }

  async bookmarkList() {
    return this.send('bookmark_list');
  }

  async recordHistory(url, title) {
    return this.send(`history_record ${url} ${title || ''}`.trimEnd());
  }

  async hasHistory(url) {
    return this.send(`history_has ${url}`);
  }

  async historyVisits(url) {
    return this.send(`history_visits ${url}`);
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

  parseHistoryList(line) {
    // url|title|visits;url|title|visits;... — best-effort session mirror; the
    // JS store is the persistence/sync authority.
    if (!line || line.trim() === '') return [];
    return line.split(';').map((entry) => {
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
    // url|title;url|title;... — best-effort session mirror; the JS store is
    // the persistence/sync authority.
    if (!line || line.trim() === '') return [];
    return line.split(';').map((entry) => {
      const pipe = entry.indexOf('|');
      if (pipe < 0) return { url: entry, title: '' };
      return { url: entry.slice(0, pipe), title: entry.slice(pipe + 1) };
    });
  }

  parseState(line) {
    // active=<id> tabs=<n> index=<i> loading=<bool>
    const out = { active: null, tabs: 0, index: null, loading: false };
    if (!line) return out;
    for (const field of line.split(' ')) {
      const eq = field.indexOf('=');
      if (eq < 0) continue;
      const key = field.slice(0, eq);
      const value = field.slice(eq + 1);
      if (key === 'active') out.active = value === 'none' ? null : Number(value);
      else if (key === 'tabs') out.tabs = Number(value);
      else if (key === 'index') out.index = value === 'none' ? null : Number(value);
      else if (key === 'loading') out.loading = value === 'true';
    }
    return out;
  }

  parseTabState(line) {
    // id|index|len|can_back|can_forward|loading — or the literal "missing".
    if (!line || line.trim() === '' || line.trim() === 'missing') return null;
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

module.exports = { RattleBrowserCore };
