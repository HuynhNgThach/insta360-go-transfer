'use strict';

const $ = (id) => document.getElementById(id);
const state = {
  files: [],
  selected: new Set(), // camera paths
  filter: 'all',
  sort: { key: 'date', asc: false },
  jobs: [],
};

// ---------- helpers ----------
async function api(path, body) {
  const opts = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const res = await fetch(path, opts);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

function fmtBytes(n) {
  if (n == null) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function fmtEta(sec) {
  if (!isFinite(sec) || sec <= 0) return '';
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
  return `${Math.floor(sec / 3600)}h ${Math.round((sec % 3600) / 60)}m`;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- status / config ----------
async function checkStatus() {
  try {
    const s = await api('/api/status');
    $('statusDot').className = 'dot ' + (s.connected ? 'ok' : 'err');
    if (s.connected) {
      const i = s.info || {};
      const model = [i.manufacturer, i.model].filter(Boolean).join(' ') || 'Camera';
      const fw = i.firmwareVersion ? ` · firmware ${i.firmwareVersion}` : '';
      $('statusText').textContent = `${model} connected at ${s.config.cameraHost}${fw}${s.note ? ' · ' + s.note : ''}`;
    } else {
      $('statusText').textContent = `No camera at ${s.config.cameraHost}${s.error ? ' (' + s.error + ')' : ''}. Join the camera's WiFi first.`;
    }
    if (document.activeElement !== $('hostInput')) $('hostInput').value = s.config.cameraHost;
    if (document.activeElement !== $('dirInput')) $('dirInput').value = s.config.downloadDir;
    return s.connected;
  } catch (e) {
    $('statusDot').className = 'dot err';
    $('statusText').textContent = 'Local server not reachable: ' + e.message;
    return false;
  }
}

$('configForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  await api('/api/config', { cameraHost: $('hostInput').value, downloadDir: $('dirInput').value });
  if (await checkStatus()) refresh();
});

$('openFolderBtn').addEventListener('click', () => api('/api/open-folder', {}));

// ---------- file list ----------
async function refresh() {
  const btn = $('refreshBtn');
  btn.disabled = true;
  btn.textContent = 'Loading…';
  $('listMeta').textContent = '';
  try {
    const r = await api('/api/files');
    state.files = r.files;
    const known = new Set(r.files.map((f) => f.path));
    for (const p of [...state.selected]) if (!known.has(p)) state.selected.delete(p);
    const total = r.files.reduce((a, f) => a + (f.size || 0), 0);
    $('listMeta').textContent = `${r.files.length} files · ${fmtBytes(total)} on camera · listed via ${{ tcp: 'camera control port 6666', osc: 'OSC API', 'http-index': 'HTTP directory index' }[r.method] || r.method}` +
      (r.errors?.length ? ` · notes: ${r.errors.join('; ')}` : '');
    render();
  } catch (e) {
    $('listMeta').textContent = 'Could not list files: ' + e.message;
    state.files = [];
    render();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Refresh list';
  }
}

function visibleFiles() {
  let list = state.files;
  if (state.filter === 'new') list = list.filter((f) => f.local !== 'done');
  else if (state.filter !== 'all') list = list.filter((f) => f.type === state.filter);
  const { key, asc } = state.sort;
  const dir = asc ? 1 : -1;
  return [...list].sort((a, b) => {
    const va = a[key] ?? '', vb = b[key] ?? '';
    if (typeof va === 'number' || typeof vb === 'number') return ((Number(va) || 0) - (Number(vb) || 0)) * dir;
    return String(va).localeCompare(String(vb)) * dir;
  });
}

const LOCAL_LABEL = { done: 'Copied', partial: 'Partial', mismatch: 'Size differs' };

function render() {
  const list = visibleFiles();
  $('empty').hidden = state.files.length > 0;
  $('table').hidden = state.files.length === 0;

  document.querySelectorAll('th[data-sort]').forEach((th) => {
    th.classList.toggle('sorted', th.dataset.sort === state.sort.key);
    th.classList.toggle('asc', th.dataset.sort === state.sort.key && state.sort.asc);
  });

  $('tbody').innerHTML = list.map((f) => {
    const sel = state.selected.has(f.path);
    const previewable = /\.(mp4|mov|jpe?g|png)$/i.test(f.name);
    return `<tr class="${sel ? 'selected' : ''}" data-path="${esc(f.path)}">
      <td><input type="checkbox" ${sel ? 'checked' : ''}></td>
      <td class="name">${esc(f.name)}</td>
      <td><span class="tag ${f.type}">${f.type === 'proxy' ? 'LRV' : f.type}</span></td>
      <td class="num">${fmtBytes(f.size)}</td>
      <td>${fmtDate(f.date)}</td>
      <td class="state-${f.local || 'none'}">${LOCAL_LABEL[f.local] || ''}</td>
      <td>${previewable ? '<button class="ghost small" data-preview>Preview</button>' : ''}</td>
    </tr>`;
  }).join('');

  const allVisibleSelected = list.length > 0 && list.every((f) => state.selected.has(f.path));
  $('selectAll').checked = allVisibleSelected;
  updateSelInfo();
}

function updateSelInfo() {
  const sel = state.files.filter((f) => state.selected.has(f.path));
  const size = sel.reduce((a, f) => a + (f.size || 0), 0);
  // Always show text so the toolbar width (and row positions) never jump.
  $('selInfo').textContent = sel.length ? `${sel.length} selected · ${fmtBytes(size)}` : 'Nothing selected';
  $('downloadBtn').disabled = sel.length === 0;
}

$('tbody').addEventListener('click', (e) => {
  const tr = e.target.closest('tr');
  if (!tr) return;
  const p = tr.dataset.path;
  if (e.target.closest('[data-preview]')) return openPreview(state.files.find((f) => f.path === p));
  if (state.selected.has(p)) state.selected.delete(p); else state.selected.add(p);
  render();
});

$('selectAll').addEventListener('change', (e) => {
  for (const f of visibleFiles()) {
    if (e.target.checked) state.selected.add(f.path); else state.selected.delete(f.path);
  }
  render();
});

$('filters').addEventListener('click', (e) => {
  const b = e.target.closest('[data-f]');
  if (!b) return;
  state.filter = b.dataset.f;
  document.querySelectorAll('#filters .chip').forEach((c) => c.classList.toggle('on', c === b));
  render();
});

document.querySelectorAll('th[data-sort]').forEach((th) => th.addEventListener('click', () => {
  const k = th.dataset.sort;
  state.sort = state.sort.key === k ? { key: k, asc: !state.sort.asc } : { key: k, asc: k === 'name' || k === 'type' };
  render();
}));

$('refreshBtn').addEventListener('click', refresh);

$('downloadBtn').addEventListener('click', async () => {
  const files = state.files.filter((f) => state.selected.has(f.path)).map(({ name, path, size }) => ({ name, path, size }));
  await api('/api/download', { files });
  state.selected.clear();
  render();
  pollJobs();
});

// ---------- preview ----------
function openPreview(f) {
  if (!f) return;
  const src = '/api/media?path=' + encodeURIComponent(f.path);
  $('previewName').textContent = f.name;
  $('previewBody').innerHTML = /\.(mp4|mov)$/i.test(f.name)
    ? `<video src="${src}" controls autoplay></video>`
    : `<img src="${src}" alt="">`;
  $('preview').showModal();
}
function closePreview() {
  $('previewBody').innerHTML = ''; // stops video stream
  $('preview').close();
}
$('closePreview').addEventListener('click', closePreview);
$('preview').addEventListener('cancel', (e) => { e.preventDefault(); closePreview(); });

// ---------- diagnostics ----------
$('diagBtn').addEventListener('click', async () => {
  const btn = $('diagBtn');
  btn.disabled = true;
  btn.textContent = 'Running…';
  try {
    const r = await api('/api/diagnose', {});
    $('diagFile').textContent = `Saved to ${r.file}`;
    $('diagText').textContent = r.text;
  } catch (e) {
    $('diagFile').textContent = '';
    $('diagText').textContent = 'Diagnostics failed: ' + e.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Diagnostics';
  }
  $('diag').showModal();
});
$('closeDiag').addEventListener('click', () => $('diag').close());
$('copyDiag').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('diagText').textContent);
  $('copyDiag').textContent = 'Copied';
  setTimeout(() => ($('copyDiag').textContent = 'Copy'), 1500);
});

// ---------- transfers ----------
const STATUS_LABEL = { queued: 'Queued', downloading: '', done: 'Done', skipped: 'Already copied', error: 'Failed', cancelled: 'Cancelled' };
let pollTimer = null;
let hadActive = false;

async function pollJobs() {
  clearTimeout(pollTimer);
  let active = false;
  try {
    const r = await api('/api/jobs');
    state.jobs = r.jobs;
    active = r.jobs.some((j) => j.status === 'queued' || j.status === 'downloading');
    renderJobs();
  } catch {}
  // Downloads just finished: refresh "On laptop" column.
  if (hadActive && !active && state.files.length) refresh();
  hadActive = active;
  pollTimer = setTimeout(pollJobs, active ? 700 : 3000);
}

function renderJobs() {
  const jobs = state.jobs;
  const totalBytes = jobs.reduce((a, j) => a + (j.size || 0), 0);
  const gotBytes = jobs.reduce((a, j) => a + (j.status === 'cancelled' ? 0 : j.received || 0), 0);
  const speed = jobs.reduce((a, j) => a + (j.status === 'downloading' ? j.speed || 0 : 0), 0);
  const left = jobs.filter((j) => j.status === 'queued' || j.status === 'downloading').length;
  const remainingBytes = jobs.filter((j) => j.status === 'queued' || j.status === 'downloading')
    .reduce((a, j) => a + Math.max(0, (j.size || 0) - (j.received || 0)), 0);

  $('overall').textContent = jobs.length === 0
    ? 'Select files and click “Copy to laptop”.'
    : `${fmtBytes(gotBytes)} / ${fmtBytes(totalBytes)}` +
      (left ? ` · ${left} left` : jobs.some((j) => j.status === 'error' || j.status === 'cancelled') ? ' · stopped' : ' · finished') +
      (speed ? ` · ${fmtBytes(speed)}/s · ETA ${fmtEta(remainingBytes / speed)}` : '');

  $('jobs').innerHTML = [...jobs].reverse().map((j) => {
    const pct = j.size ? Math.min(100, (j.received / j.size) * 100) : (j.status === 'done' ? 100 : 0);
    const stat = j.status === 'downloading'
      ? `${pct.toFixed(0)}% · ${fmtBytes(j.speed)}/s`
      : STATUS_LABEL[j.status];
    return `<li class="job ${j.status}">
      <div class="row"><span class="jname" title="${esc(j.name)}">${esc(j.name)}</span><span class="jstat">${stat}</span></div>
      <div class="row muted"><span>${fmtBytes(j.received)} / ${fmtBytes(j.size)}</span></div>
      <div class="bar"><i style="width:${pct}%"></i></div>
      ${j.error ? `<div class="err">${esc(j.error)}</div>` : ''}
    </li>`;
  }).join('');
}

$('cancelBtn').addEventListener('click', async () => { await api('/api/cancel', {}); pollJobs(); });
$('retryBtn').addEventListener('click', async () => { await api('/api/retry', {}); pollJobs(); });
$('clearBtn').addEventListener('click', async () => { await api('/api/clear', {}); pollJobs(); });

// ---------- boot ----------
(async () => {
  pollJobs();
  if (await checkStatus()) refresh();
  setInterval(checkStatus, 5000);
})();
