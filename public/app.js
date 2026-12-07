'use strict';

const $ = (id) => document.getElementById(id);
const state = {
  files: [],
  byPath: new Map(),
  selected: new Set(), // camera paths
  filter: 'all',
  sort: 'date-desc',
  view: localStorage.getItem('view') || 'grid',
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

// "Today, 09:15" / "Yesterday, 14:30" / "Dec 5, 2026, 10:15"
function fmtFriendlyDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diff = Math.round((today - day) / 86400000);
  if (diff === 0) return `Today, ${time}`;
  if (diff === 1) return `Yesterday, ${time}`;
  return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}, ${time}`;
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
    state.byPath = new Map(r.files.map((f) => [f.path, f]));
    for (const p of [...state.selected]) if (!state.byPath.has(p)) state.selected.delete(p);
    const total = r.files.reduce((a, f) => a + (f.size || 0), 0);
    const proxies = r.files.filter((f) => f.proxyFor).length;
    $('listMeta').textContent = `${r.files.length} files · ${fmtBytes(total)} on camera` +
      (proxies ? ` · ${proxies} LRV preview files hidden (see LRV filter)` : '') +
      ` · listed via ${{ tcp: 'camera control port 6666', osc: 'OSC API', 'http-index': 'HTTP directory index' }[r.method] || r.method}` +
      (r.errors?.length ? ` · notes: ${r.errors.join('; ')}` : '');
    renderList();
  } catch (e) {
    $('listMeta').textContent = 'Could not list files: ' + e.message;
    state.files = [];
    state.byPath = new Map();
    renderList();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Refresh list';
  }
}

const SORTS = {
  'date-desc': (a, b) => (b.date || '').localeCompare(a.date || '') || a.name.localeCompare(b.name),
  'date-asc': (a, b) => (a.date || '').localeCompare(b.date || '') || a.name.localeCompare(b.name),
  'size-desc': (a, b) => (b.size || 0) - (a.size || 0),
  'name-asc': (a, b) => a.name.localeCompare(b.name),
};

function visibleFiles() {
  let list = state.files;
  if (state.filter === 'all') list = list.filter((f) => !f.proxyFor); // LRV next to its video: hide
  else if (state.filter === 'new') list = list.filter((f) => f.local !== 'done' && !f.proxyFor);
  else list = list.filter((f) => f.type === state.filter);
  return [...list].sort(SORTS[state.sort] || SORTS['date-desc']);
}

const LOCAL_LABEL = { done: 'Copied', partial: 'Partial', mismatch: 'Size differs' };
const TYPE_LABEL = { video: 'Video', photo: 'Photo', proxy: 'LRV', other: 'File' };

function thumbHtml(f, small) {
  const isVideo = f.type === 'video' || f.type === 'proxy';
  const ext = (f.name.split('.').pop() || '').toUpperCase();
  return `<div class="thumb${small ? ' small' : ''}" ${isVideo && !small ? 'data-video' : ''}>
    <div class="thumb-media">
      <div class="thumb-ph"><span>${esc(ext)}</span></div>
      <img class="thumb-img" alt="" hidden>
    </div>
    ${small ? '' : `
    <span class="badge dur" hidden></span>
    ${f.local === 'done' ? '<span class="badge copied" title="Already on your laptop">✓ Copied</span>' : ''}
    <span class="check"><input type="checkbox" tabindex="-1" aria-label="Select ${esc(f.name)}"></span>
    ${isVideo || /\.(jpe?g|png)$/i.test(f.name) ? '<button class="expand" data-preview title="Open full preview">⤢</button>' : ''}
    <div class="hover-bar"><i></i></div>`}
  </div>`;
}

function cardHtml(f) {
  const sub = [fmtFriendlyDate(f.date), fmtBytes(f.size)].filter(Boolean).join(' · ');
  const local = f.local && f.local !== 'done' ? ` · <span class="state-${f.local}">${LOCAL_LABEL[f.local]}</span>` : '';
  return `<article class="card" data-path="${esc(f.path)}">
    ${thumbHtml(f, false)}
    <div class="card-meta">
      <div class="card-title" title="${esc(f.name)}">${esc(f.name)}</div>
      <div class="card-sub"><span class="tag ${f.type}">${TYPE_LABEL[f.type] || f.type}</span> ${sub}${local}</div>
    </div>
  </article>`;
}

function rowHtml(f) {
  const previewable = f.type === 'video' || f.type === 'proxy' || /\.(jpe?g|png)$/i.test(f.name);
  return `<tr data-path="${esc(f.path)}">
    <td><input type="checkbox" tabindex="-1"></td>
    <td class="c-thumb">${thumbHtml(f, true)}</td>
    <td class="name">${esc(f.name)}</td>
    <td><span class="tag ${f.type}">${TYPE_LABEL[f.type] || f.type}</span></td>
    <td class="num">${fmtBytes(f.size)}</td>
    <td>${fmtDate(f.date)}</td>
    <td class="state-${f.local || 'none'}">${LOCAL_LABEL[f.local] || ''}</td>
    <td>${previewable ? '<button class="ghost small" data-preview>Preview</button>' : ''}</td>
  </tr>`;
}

// Full rebuild: on new list, filter, sort or view change. Selection changes
// only touch classes (updateSelectionUI) so thumbnails and hover video survive.
function renderList() {
  HoverPreview.stop();
  const list = visibleFiles();
  const has = state.files.length > 0;
  $('empty').hidden = has;
  $('grid').hidden = !has || state.view !== 'grid';
  $('table').hidden = !has || state.view !== 'list';
  document.querySelectorAll('#viewToggle button').forEach((b) => b.classList.toggle('on', b.dataset.view === state.view));
  $('sortSel').value = state.sort;

  if (state.view === 'grid') {
    $('grid').innerHTML = list.length ? list.map(cardHtml).join('') : '<p class="muted">No files match this filter.</p>';
    $('tbody').innerHTML = '';
  } else {
    $('tbody').innerHTML = list.map(rowHtml).join('');
    $('grid').innerHTML = '';
  }
  const container = state.view === 'grid' ? $('grid') : $('tbody');
  container.querySelectorAll('[data-path]').forEach((el) => {
    const f = state.byPath.get(el.dataset.path);
    const thumb = el.querySelector('.thumb');
    if (f && thumb) Thumbs.observe(thumb, f);
  });
  updateSelectionUI();
}

function updateSelectionUI() {
  document.querySelectorAll('#grid [data-path], #tbody [data-path]').forEach((el) => {
    const sel = state.selected.has(el.dataset.path);
    el.classList.toggle('selected', sel);
    const cb = el.querySelector('input[type=checkbox]');
    if (cb) cb.checked = sel;
  });
  const list = visibleFiles();
  $('selectAll').checked = list.length > 0 && list.every((f) => state.selected.has(f.path));
  const sel = state.files.filter((f) => state.selected.has(f.path));
  const size = sel.reduce((a, f) => a + (f.size || 0), 0);
  // Always show text so the toolbar width (and item positions) never jump.
  $('selInfo').textContent = sel.length ? `${sel.length} selected · ${fmtBytes(size)}` : 'Nothing selected';
  $('downloadBtn').disabled = sel.length === 0;
}

function onItemClick(e) {
  const item = e.target.closest('[data-path]');
  if (!item) return;
  const p = item.dataset.path;
  if (e.target.closest('[data-preview]')) return openPreview(state.byPath.get(p));
  if (state.selected.has(p)) state.selected.delete(p); else state.selected.add(p);
  updateSelectionUI();
}
$('grid').addEventListener('click', onItemClick);
$('tbody').addEventListener('click', onItemClick);
$('grid').addEventListener('dblclick', (e) => {
  const item = e.target.closest('[data-path]');
  if (item) openPreview(state.byPath.get(item.dataset.path));
});
HoverPreview.attach($('grid'), (thumb) => state.byPath.get(thumb.closest('[data-path]')?.dataset.path));

$('selectAll').addEventListener('change', (e) => {
  for (const f of visibleFiles()) {
    if (e.target.checked) state.selected.add(f.path); else state.selected.delete(f.path);
  }
  updateSelectionUI();
});

$('filters').addEventListener('click', (e) => {
  const b = e.target.closest('[data-f]');
  if (!b) return;
  state.filter = b.dataset.f;
  document.querySelectorAll('#filters .chip').forEach((c) => c.classList.toggle('on', c === b));
  renderList();
});

$('sortSel').addEventListener('change', (e) => {
  state.sort = e.target.value;
  renderList();
});

const HEADER_SORT = { name: 'name-asc', size: 'size-desc', date: 'date-desc' };
document.querySelectorAll('th[data-sort]').forEach((th) => th.addEventListener('click', () => {
  const s = HEADER_SORT[th.dataset.sort];
  state.sort = state.sort === s && s === 'date-desc' ? 'date-asc' : s;
  renderList();
}));

$('viewToggle').addEventListener('click', (e) => {
  const b = e.target.closest('[data-view]');
  if (!b || b.dataset.view === state.view) return;
  state.view = b.dataset.view;
  localStorage.setItem('view', state.view);
  renderList();
});

$('refreshBtn').addEventListener('click', refresh);

$('downloadBtn').addEventListener('click', async () => {
  const files = state.files.filter((f) => state.selected.has(f.path)).map(({ name, path, size }) => ({ name, path, size }));
  await api('/api/download', { files });
  state.selected.clear();
  updateSelectionUI();
  pollJobs();
});

// ---------- full preview ----------
function openPreview(f) {
  if (!f) return;
  HoverPreview.stop();
  const src = '/api/media?path=' + encodeURIComponent(f.path);
  $('previewName').textContent = f.name;
  $('previewBody').innerHTML = f.type === 'video' || f.type === 'proxy'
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
  Thumbs.setBusy(active);
  // Downloads just finished: refresh the "Copied" badges.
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
  renderList();
  pollJobs();
  if (await checkStatus()) refresh();
  setInterval(checkStatus, 5000);
})();
