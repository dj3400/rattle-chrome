'use strict';

(() => {
  const bridge = window.chromeClone;
  const P = window.Pages;
  const $ = (id) => document.getElementById(id);
  const bodyEl = $('tmBody');
  const emptyEl = $('tmEmpty');
  const tableWrapEl = $('tmTableWrap');
  const summaryEl = $('tmSummary');
  const refreshBtn = $('tmRefreshBtn');
  const endBtn = $('tmEndBtn');
  const errorEl = $('tmError');
  const modal = $('tmModal');
  const modalText = $('tmModalText');
  const cancelBtn = $('tmCancelBtn');
  const confirmBtn = $('tmConfirmBtn');

  let processes = [];
  let selectedPid = null;
  let pendingEnd = null;
  // Column sorting like Chrome's Task Manager: click a header to sort;
  // clicking the active column toggles direction. Text columns start
  // ascending, numeric columns start descending (largest first).
  let sortKey = null;
  let sortDir = 1;
  const NUMERIC_KEYS = new Set(['pid', 'cpuPercent', 'memoryKB']);

  function sortValue(proc, key) {
    if (key === 'name') return String(proc.tabTitle || proc.name || '');
    if (key === 'type') return String(proc.type || '');
    return Number(proc[key]) || 0;
  }

  function sortedProcesses() {
    if (!sortKey) return processes;
    const numeric = NUMERIC_KEYS.has(sortKey);
    return [...processes].sort((a, b) => {
      const av = sortValue(a, sortKey);
      const bv = sortValue(b, sortKey);
      const cmp = numeric ? av - bv : String(av).localeCompare(String(bv));
      return cmp * sortDir;
    });
  }

  function syncSortHeaders() {
    document.querySelectorAll('th[data-sort-key]').forEach((th) => {
      const active = th.dataset.sortKey === sortKey;
      if (active) th.setAttribute('aria-sort', sortDir > 0 ? 'ascending' : 'descending');
      else th.removeAttribute('aria-sort');
      const arrow = th.querySelector('.tm-sort-arrow');
      if (arrow) arrow.textContent = active ? (sortDir > 0 ? '▲' : '▼') : '';
    });
  }

  function toggleSort(key) {
    if (sortKey === key) {
      sortDir = -sortDir;
    } else {
      sortKey = key;
      sortDir = NUMERIC_KEYS.has(key) ? -1 : 1;
    }
    syncSortHeaders();
    render();
  }

  function fmtMemory(kb) {
    const n = Number(kb) || 0;
    if (!Number.isFinite(n) || n <= 0) return '0 MB';
    if (n < 1024) return `${Math.round(n)} KB`;
    return `${(n / 1024).toFixed(n / 10240 >= 10 ? 0 : 1)} MB`;
  }

  function fmtCpu(cpu) {
    const n = Number(cpu) || 0;
    return `${n.toFixed(1)}%`;
  }

  function showError(message) {
    errorEl.textContent = message || '';
    errorEl.hidden = !message;
  }

  function selectedProcess() {
    return processes.find((p) => p.pid === selectedPid) || null;
  }

  function syncEndButton() {
    const proc = selectedProcess();
    endBtn.disabled = !(proc && proc.endable);
    endBtn.title = proc && !proc.endable
      ? 'The browser process cannot be ended from Task Manager'
      : '';
  }

  function render() {
    const rows = sortedProcesses().map((proc) => {
      const tr = P.el('tr');
      if (proc.pid === selectedPid) tr.className = 'tm-selected';
      tr.dataset.pid = String(proc.pid);
      tr.tabIndex = 0;

      const name = P.el('td', 'tm-name-cell', proc.name || `${proc.type || 'Process'} ${proc.pid || ''}`);
      name.title = proc.tabTitle || proc.name || '';
      const type = P.el('td', 'tm-type-cell', proc.type || '');
      const pid = P.el('td', 'tm-num', proc.pid == null ? '' : String(proc.pid));
      const cpu = P.el('td', 'tm-num', fmtCpu(proc.cpuPercent));
      const mem = P.el('td', 'tm-num', fmtMemory(proc.memoryKB));
      tr.append(name, type, pid, cpu, mem);

      tr.addEventListener('click', () => select(proc.pid));
      tr.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          select(proc.pid);
        }
      });
      return tr;
    });
    bodyEl.replaceChildren(...rows);
    const none = processes.length === 0;
    emptyEl.hidden = !none;
    tableWrapEl.hidden = none;
    if (selectedPid != null && !selectedProcess()) selectedPid = null;
    syncEndButton();

    if (processes.length) {
      const tabs = processes.filter((p) => p.type === 'Tab').length;
      const totalKb = processes.reduce((sum, p) => sum + (Number(p.memoryKB) || 0), 0);
      summaryEl.textContent = `${processes.length} processes · ${tabs} tab${tabs === 1 ? '' : 's'} · ${fmtMemory(totalKb)} total`;
    } else {
      summaryEl.textContent = '';
    }
  }

  function select(pid) {
    selectedPid = pid;
    render();
  }

  async function refresh(showErrorOnFail = true) {
    try {
      const updated = await bridge.action('taskmanager.list', {});
      if (updated && Array.isArray(updated.processes)) {
        processes = updated.processes;
        if (updated.data && Array.isArray(updated.data.processes)) processes = updated.data.processes;
        showError('');
      } else if (updated && updated.data && Array.isArray(updated.data.processes)) {
        processes = updated.data.processes;
        showError('');
      } else if (showErrorOnFail) {
        showError('Could not read the process list. Please try Refresh again.');
      }
      render();
    } catch {
      if (showErrorOnFail) showError('Could not read the process list. Please try Refresh again.');
      render();
    }
  }

  function openEndConfirm() {
    const proc = selectedProcess();
    if (!proc || !proc.endable) return;
    pendingEnd = proc;
    modalText.textContent = `End “${proc.name}” (PID ${proc.pid})? The tab will stop responding and show a crashed page. You can reload it afterwards.`;
    modal.hidden = false;
    cancelBtn.focus();
  }

  function closeModal() {
    pendingEnd = null;
    modal.hidden = true;
  }

  document.querySelectorAll('th[data-sort-key]').forEach((th) => {
    th.addEventListener('click', () => toggleSort(th.dataset.sortKey));
    th.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggleSort(th.dataset.sortKey);
      }
    });
  });

  refreshBtn.addEventListener('click', () => refresh(true));
  endBtn.addEventListener('click', openEndConfirm);
  cancelBtn.addEventListener('click', closeModal);
  modal.addEventListener('click', (event) => { if (event.target === modal) closeModal(); });
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !modal.hidden) closeModal();
  });
  document.addEventListener('keydown', (event) => {
    if ((event.key === 'F5' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r')) && modal.hidden) {
      // Let the shell handle reload shortcuts; F5 here just refreshes the live list.
      refresh(false);
    }
  });

  confirmBtn.addEventListener('click', async () => {
    const proc = pendingEnd;
    closeModal();
    if (!proc) return;
    try {
      const updated = await bridge.action('taskmanager.end', { pid: proc.pid });
      if (updated && updated.actionError) {
        showError(updated.actionError);
      } else {
        showError('');
        if (selectedPid === proc.pid) selectedPid = null;
      }
    } catch {
      showError('Could not end that process. It may have already closed.');
    }
    await refresh(false);
  });

  bridge.onData((message) => {
    if (!message) return;
    if (message.theme) P.setTheme(message.theme);
    const data = message.data;
    if (data && Array.isArray(data.processes)) {
      processes = data.processes;
      render();
    }
  });

  (async () => {
    try {
      const boot = await bridge.getBootstrap();
      P.setTheme(boot.theme);
      if (boot.data && Array.isArray(boot.data.processes)) processes = boot.data.processes;
      render();
    } catch {
      render();
    }
    await refresh(false);
  })();
})();
