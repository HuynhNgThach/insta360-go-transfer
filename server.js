#!/usr/bin/env node
// Insta360 GO Ultra WiFi file browser — local proxy server.
// Zero dependencies. Requires Node 18+.
//
// Your laptop joins the camera's WiFi hotspot. This server talks to the camera
// over HTTP (OSC API, with a plain directory-listing fallback), and saves files
// straight to a folder on your laptop. The browser UI talks only to this server,
// which avoids CORS problems with the camera.

'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { InstaSession } = require('./insta-tcp');

const PORT = Number(process.env.PORT || 3360);
const BIND = process.env.BIND || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const config = {
  cameraHost: process.env.CAMERA_HOST || '192.168.42.1',
  downloadDir: process.env.DOWNLOAD_DIR || path.join(os.homedir(), 'Downloads', 'Insta360'),
  tcpPort: Number(process.env.CAMERA_TCP_PORT || 6666),
};

// ---------------------------------------------------------------------------
// TCP control session (port 6666). Kept open while listing/downloading, since
// some cameras only serve files to a client that holds a session.
// ---------------------------------------------------------------------------

let tcpSession = null;
let tcpIdleTimer = null;

function cameraIp() {
  return config.cameraHost.split(':')[0];
}

async function getTcpSession(log) {
  if (tcpSession && !tcpSession.closed && tcpSession.host === cameraIp() && tcpSession.port === config.tcpPort) {
    touchTcpSession();
    return tcpSession;
  }
  tcpSession?.close();
  const s = new InstaSession(cameraIp(), config.tcpPort, { log });
  tcpSession = s;
  try {
    await s.connect();
  } catch (e) {
    if (tcpSession === s) tcpSession = null;
    throw e;
  }
  touchTcpSession();
  return s;
}

// Close the session after 2 idle minutes (no listing, no downloads).
function touchTcpSession() {
  clearTimeout(tcpIdleTimer);
  tcpIdleTimer = setTimeout(() => {
    if (jobs.some((j) => j.status === 'downloading' || j.status === 'queued')) return touchTcpSession();
    tcpSession?.close();
    tcpSession = null;
  }, 120000);
}

// "/mnt/sdcard/DCIM/Camera01/x.mp4" or "DCIM/Camera01/x.mp4" -> "/DCIM/Camera01/x.mp4"
function uriToCameraPath(uri) {
  if (/^https?:\/\//i.test(uri)) return toCameraPath(uri);
  const i = uri.indexOf('/DCIM/');
  if (i >= 0) return uri.slice(i);
  if (uri.startsWith('DCIM/')) return '/' + uri;
  return uri.startsWith('/') ? uri : '/' + uri;
}

// Insta360 names carry the capture time: VID_20261205_101500_00_001.mp4
function dateFromName(name) {
  const m = /_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})_/.exec(name);
  if (!m) return null;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`);
  return isNaN(d) ? null : d.toISOString();
}

// Size via HEAD; if the camera doesn't answer HEAD, ask for 1 byte and read Content-Range.
async function remoteSize(p) {
  try {
    const r = await cameraFetch(p, { method: 'HEAD' }, 5000);
    const len = Number(r.headers.get('content-length'));
    if (r.ok && len > 0) return len;
  } catch {}
  try {
    const r = await cameraFetch(p, { headers: { Range: 'bytes=0-0' } }, 5000);
    const cr = r.headers.get('content-range');
    r.body?.cancel().catch(() => {});
    const m = cr && /\/(\d+)$/.exec(cr);
    if (m) return Number(m[1]);
    const len = Number(r.headers.get('content-length'));
    if (r.status === 200 && len > 1) return len;
  } catch {}
  return null;
}

async function listViaTcp() {
  const s = await getTcpSession();
  const { uris } = await s.getFileList();
  const files = uris.map((uri) => {
    const p = uriToCameraPath(uri);
    const name = path.posix.basename(p);
    return { name, path: p, size: null, date: dateFromName(name), width: null, height: null, type: classify(name), uri };
  });
  let i = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (i < files.length) {
        const f = files[i++];
        f.size = await remoteSize(f.path);
      }
    }),
  );
  return files;
}

// ---------------------------------------------------------------------------
// Camera HTTP helpers
// ---------------------------------------------------------------------------

function cameraUrl(p) {
  return `http://${config.cameraHost}${p.startsWith('/') ? p : '/' + p}`;
}

// The camera reports absolute URLs like http://192.168.42.1:80/DCIM/Camera01/x.mp4.
// Keep only the path so the configured host is always used (helps with the mock).
function toCameraPath(fileUrl) {
  try {
    const u = new URL(fileUrl, cameraUrl('/'));
    return u.pathname;
  } catch {
    return null;
  }
}

async function cameraFetch(p, opts = {}, timeoutMs = 5000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(cameraUrl(p), { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

const OSC_HEADERS = {
  'Content-Type': 'application/json;charset=utf-8',
  Accept: 'application/json',
  'X-XSRF-Protected': '1',
};

// Insta360 asks clients not to send overlapping OSC commands.
let oscChain = Promise.resolve();
function oscExecute(name, parameters = {}, headers = OSC_HEADERS) {
  const run = async () => {
    const res = await cameraFetch(
      '/osc/commands/execute',
      { method: 'POST', headers, body: JSON.stringify({ name, parameters }) },
      10000,
    );
    if (!res.ok) {
      // Keep the camera's own error text: it usually names the bad parameter.
      const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
      const err = new Error(`OSC ${name} HTTP ${res.status}${body ? ` — ${body}` : ''}`);
      err.status = res.status;
      throw err;
    }
    const json = await res.json();
    if (json.state === 'error') throw new Error(`OSC ${name}: ${json.error?.message || json.error?.code || 'error'}`);
    return json.results || {};
  };
  const p = oscChain.then(run, run);
  oscChain = p.catch(() => {});
  return p;
}

// ---------------------------------------------------------------------------
// File listing
// ---------------------------------------------------------------------------

const VIDEO_EXT = new Set(['.mp4', '.mov', '.insv', '.lrv']);
const PHOTO_EXT = new Set(['.jpg', '.jpeg', '.insp', '.dng', '.png']);

function classify(name) {
  const ext = path.extname(name).toLowerCase();
  if (VIDEO_EXT.has(ext)) return ext === '.lrv' ? 'proxy' : 'video';
  if (PHOTO_EXT.has(ext)) return 'photo';
  return 'other';
}

// OSC dates look like "2025:08:21 14:03:11+08:00" or "2025:08:21 14:03:11".
function parseOscDate(s) {
  if (!s) return null;
  const m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})(.*)$/.exec(s);
  if (!m) return null;
  const tz = m[7] && /^[+-]\d{2}:\d{2}$/.test(m[7]) ? m[7] : '';
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${tz}`);
  return isNaN(d) ? null : d.toISOString();
}

const PLAIN_HEADERS = { 'Content-Type': 'application/json' };

// Cameras differ in which listFiles parameters they accept (HTTP 400 on the
// wrong ones). Try these in order and remember the first that works.
const LIST_VARIANTS = [
  { label: 'listFiles paged', name: 'camera.listFiles', paged: true, params: (s, n) => ({ fileType: 'all', startPosition: s, entryCount: n, maxThumbSize: 0 }) },
  { label: 'listFiles no thumb', name: 'camera.listFiles', params: () => ({ fileType: 'all', entryCount: 1000, maxThumbSize: 0 }) },
  { label: 'listFiles null thumb', name: 'camera.listFiles', params: () => ({ fileType: 'all', entryCount: 1000, maxThumbSize: null }) },
  { label: 'listFiles minimal', name: 'camera.listFiles', params: () => ({ fileType: 'all', entryCount: 1000 }) },
  { label: 'listFiles video', name: 'camera.listFiles', params: () => ({ fileType: 'video', entryCount: 1000, maxThumbSize: null }) },
  { label: 'listFiles small', name: 'camera.listFiles', params: () => ({ fileType: 'all', entryCount: 50, maxThumbSize: 0 }) },
  { label: 'listImages (OSC v1)', name: 'camera.listImages', params: () => ({ entryCount: 1000, includeThumb: false }) },
];
let workingVariant = null; // { variant, headers }

async function fetchAllEntries(variant, headers) {
  if (!variant.paged) {
    const r = await oscExecute(variant.name, variant.params(), headers);
    return r.entries || [];
  }
  const pageSize = 100;
  const entries = [];
  let total = Infinity;
  for (let start = 0; start < total && start < 20000; start += pageSize) {
    const r = await oscExecute(variant.name, variant.params(start, pageSize), headers);
    const page = r.entries || [];
    total = typeof r.totalEntries === 'number' ? r.totalEntries : entries.length + page.length;
    entries.push(...page);
    if (page.length === 0) break;
  }
  return entries;
}

async function listViaOsc() {
  let entries = null;
  const tried = [];
  const candidates = workingVariant
    ? [workingVariant]
    : LIST_VARIANTS.flatMap((v) => [{ variant: v, headers: OSC_HEADERS }, { variant: v, headers: PLAIN_HEADERS }]);
  for (const c of candidates) {
    try {
      entries = await fetchAllEntries(c.variant, c.headers);
      if (workingVariant === c) break;
      workingVariant = c;
      console.log(`listFiles works with: ${c.variant.label}${c.headers === PLAIN_HEADERS ? ' (plain headers)' : ''}`);
      break;
    } catch (e) {
      tried.push(`${c.variant.label}: ${e.message}`);
      if (workingVariant === c) workingVariant = null;
      // Not a "bad request" problem: no point trying other parameter sets.
      if (e.status && e.status !== 400 && e.status !== 422) break;
      if (e.name === 'AbortError') break;
    }
  }
  if (!entries) throw new Error(tried[0] + (tried.length > 1 ? ` (+${tried.length - 1} other variants failed, see Diagnostics)` : ''));
  return entries
    .map((e) => {
      const p = toCameraPath(e.fileUrl || e.uri || '');
      if (!p) return null;
      const name = e.name || path.posix.basename(p);
      return {
        name,
        path: p,
        size: typeof e.size === 'number' ? e.size : null,
        date: parseOscDate(e.dateTimeZone || e.dateTime),
        width: e.width || null,
        height: e.height || null,
        type: classify(name),
      };
    })
    .filter(Boolean);
}

// Fallback: some firmwares just serve /DCIM/ as an HTML directory listing.
async function listViaHttpIndex() {
  const files = [];
  const seen = new Set();
  async function walk(dir, depth) {
    if (depth > 3 || seen.has(dir)) return;
    seen.add(dir);
    const res = await cameraFetch(dir, {}, 8000);
    if (!res.ok) throw new Error(`GET ${dir} HTTP ${res.status}`);
    const html = await res.text();
    const hrefs = [...html.matchAll(/href\s*=\s*["']([^"'#?]+)["']/gi)].map((m) => m[1]);
    for (const href of hrefs) {
      if (href.startsWith('..') || href === '/' || /^[a-z]+:/i.test(href) && !href.startsWith(cameraUrl('/'))) continue;
      const abs = new URL(href, cameraUrl(dir)).pathname;
      if (!abs.startsWith(dir) || abs === dir) continue;
      if (abs.endsWith('/')) await walk(abs, depth + 1);
      else {
        const name = decodeURIComponent(path.posix.basename(abs));
        files.push({ name, path: abs, size: null, date: null, width: null, height: null, type: classify(name) });
      }
    }
  }
  // /DCIM/ itself may be forbidden (403) while a subfolder is listable.
  const roots = ['/DCIM/', '/DCIM/Camera01/', '/DCIM/Camera02/'];
  const errs = [];
  for (const root of roots) {
    try {
      await walk(root, 0);
      if (files.length) break;
    } catch (e) {
      errs.push(e.message);
    }
  }
  if (!files.length && errs.length === roots.length) throw new Error(errs.join(', '));
  // Fill sizes with HEAD requests, 4 at a time.
  let i = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (i < files.length) {
        const f = files[i++];
        try {
          const r = await cameraFetch(f.path, { method: 'HEAD' }, 5000);
          const len = Number(r.headers.get('content-length'));
          if (len > 0) f.size = len;
          const lm = r.headers.get('last-modified');
          if (lm) f.date = new Date(lm).toISOString();
        } catch {}
      }
    }),
  );
  return files;
}

async function localState(name, size) {
  try {
    const st = await fsp.stat(path.join(config.downloadDir, name));
    if (size == null || st.size === size) return 'done';
    return 'mismatch';
  } catch {}
  try {
    await fsp.stat(path.join(config.downloadDir, name + '.part'));
    return 'partial';
  } catch {}
  return null;
}

let lastListing = { method: null, files: [] };

// Each video usually has a low-res proxy (LRV) recorded next to it:
//   VID_20261204_190133_002.mp4        <-> LRV_20261204_190133_002.lrv
//   VID_20261205_101500_00_001.mp4     <-> LRV_20261205_101500_01_001.lrv
// The UI uses the proxy for thumbnails and hover previews: far less data over WiFi.
function captureKey(name) {
  return name
    .replace(/\.[^.]+$/, '')
    .replace(/^[A-Z]+(?:_[A-Z]+)*_(?=\d{8}_)/, '')
    .replace(/_\d{2}_(\d+)$/, '_$1');
}

function pairProxies(files) {
  const proxies = new Map();
  for (const f of files) if (f.type === 'proxy') proxies.set(captureKey(f.name), f);
  for (const f of files) {
    if (f.type !== 'video') continue;
    const lrv = proxies.get(captureKey(f.name));
    if (lrv) {
      f.proxyPath = lrv.path;
      lrv.proxyFor = f.path;
    }
  }
}

// ---------------------------------------------------------------------------
// Diagnostics: raw camera responses, saved to ./diagnostics/ for debugging.
// ---------------------------------------------------------------------------

async function runDiagnostics() {
  const lines = [`Insta360 transfer diagnostics — ${new Date().toISOString()}`, `cameraHost: ${config.cameraHost}`, ''];
  const ifaces = Object.entries(os.networkInterfaces())
    .flatMap(([n, a]) => (a || []).filter((x) => x.family === 'IPv4' && !x.internal).map((x) => `${n}=${x.address}`));
  lines.push(`laptop IPv4: ${ifaces.join(', ') || 'none'}`, '');

  async function probe(label, p, opts = {}) {
    try {
      const r = await cameraFetch(p, opts, 6000);
      // Read at most 3000 bytes: a camera that ignores Range would send a whole video.
      const chunks = [];
      let n = 0;
      if (r.body) {
        const reader = r.body.getReader();
        while (n < 3000) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          n += value.length;
        }
        reader.cancel().catch(() => {});
      }
      const raw = Buffer.concat(chunks).subarray(0, 3000);
      const printable = /^[\x09\x0a\x0d\x20-\x7e]*$/.test(raw.toString('latin1'));
      const text = printable ? raw.toString('utf8') : `(binary) ${raw.subarray(0, 32).toString('hex')}`;
      const hdrs = [...r.headers].map(([k, v]) => `${k}: ${v}`).join(' | ');
      lines.push(`### ${label}`, `HTTP ${r.status}`, `headers: ${hdrs}`, text || '(empty body)', '');
    } catch (e) {
      lines.push(`### ${label}`, `ERROR ${e.name === 'AbortError' ? 'timeout' : e.message}`, '');
    }
  }
  const post = (body, headers = OSC_HEADERS) => ({ method: 'POST', headers, body: JSON.stringify(body) });

  await probe('GET /osc/info', '/osc/info');
  await probe(`${LIST_VARIANTS[0].label}`, '/osc/commands/execute', post({ name: 'camera.listFiles', parameters: LIST_VARIANTS[0].params(0, 20) }));
  await probe('GET /DCIM/', '/DCIM/');

  // TCP control protocol (port 6666): connect, sync, GetFileList.
  lines.push(`### TCP ${cameraIp()}:${config.tcpPort}`);
  // Camera may accept only one control client: drop ours first.
  tcpSession?.close();
  tcpSession = null;
  const tcpLog = [];
  const s = new InstaSession(cameraIp(), config.tcpPort, { log: (m) => tcpLog.push(`  ${new Date().toISOString().slice(11, 23)} ${m}`) });
  let uris = [];
  try {
    await s.connect();
    tcpLog.push(`  connected, sync echoed: ${s.synced}`);
    const r = await s.getFileList();
    uris = r.uris;
    tcpLog.push(`  GetFileList OK: ${r.uris.length} uris, total ${r.total}`);
    for (const u of r.uris.slice(0, 10)) tcpLog.push(`    ${u}`);
  } catch (e) {
    tcpLog.push(`  ERROR ${e.message}`);
  }
  lines.push(...tcpLog, '');

  // Can files be fetched over HTTP? Try the first file a few ways, session still open.
  if (uris.length) {
    const u = uris.find((x) => /\.(mp4|jpg|insv|insp)$/i.test(x)) || uris[0];
    const p = uriToCameraPath(u);
    await probe(`HEAD ${p}`, p, { method: 'HEAD' });
    await probe(`GET ${p} Range 0-15`, p, { headers: { Range: 'bytes=0-15' } });
    if (p !== u && u.startsWith('/')) await probe(`HEAD ${u} (raw uri)`, u, { method: 'HEAD' });
  }
  s.close();

  const text = lines.join('\n');
  const dir = path.join(__dirname, 'diagnostics');
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, `diag-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`);
  await fsp.writeFile(file, text);
  return { text, file };
}

async function listFiles() {
  const errors = [];
  let files = null;
  let method = null;
  try {
    files = await listViaTcp();
    method = 'tcp';
  } catch (e) {
    errors.push(`TCP ${config.tcpPort}: ${e.message}`);
  }
  if (!files) {
    try {
      files = await listViaOsc();
      method = 'osc';
    } catch (e) {
      errors.push(`OSC: ${e.message}`);
    }
  }
  if (!files || files.length === 0) {
    try {
      const f = await listViaHttpIndex();
      if (f.length || !files) {
        files = f;
        method = 'http-index';
      }
    } catch (e) {
      errors.push(`HTTP index: ${e.message}`);
    }
  }
  if (!files) throw new Error(errors.join(' | ') || 'No listing method worked');
  pairProxies(files);
  for (const f of files) f.local = await localState(f.name, f.size);
  files.sort((a, b) => (b.date || '').localeCompare(a.date || '') || a.name.localeCompare(b.name));
  lastListing = { method, files };
  return { method, files, errors };
}

// ---------------------------------------------------------------------------
// Download queue
// ---------------------------------------------------------------------------

const jobs = []; // { id, name, path, size, received, status, error, speed, startedAt }
let jobSeq = 0;
let activeReq = null;
let running = false;

function isAllowedCameraPath(p) {
  return typeof p === 'string' && p.startsWith('/') && !p.includes('..') && !p.includes('\\');
}

function safeLocalName(name) {
  const base = path.basename(String(name)).replace(/[\x00-\x1f<>:"|?*]/g, '_');
  if (!base || base === '.' || base === '..') throw new Error('bad file name');
  return base;
}

function enqueue(items) {
  const added = [];
  for (const it of items) {
    if (!isAllowedCameraPath(it.path)) continue;
    const name = safeLocalName(it.name || path.posix.basename(it.path));
    if (jobs.some((j) => j.path === it.path && (j.status === 'queued' || j.status === 'downloading'))) continue;
    const job = {
      id: ++jobSeq,
      name,
      path: it.path,
      size: typeof it.size === 'number' ? it.size : null,
      received: 0,
      status: 'queued',
      error: null,
      speed: 0,
    };
    jobs.push(job);
    added.push(job.id);
  }
  pump();
  return added;
}

async function pump() {
  if (running) return;
  running = true;
  try {
    let job;
    while ((job = jobs.find((j) => j.status === 'queued'))) {
      // Cameras listed over TCP may only serve files while a session is open.
      if (lastListing.method === 'tcp') await getTcpSession().catch(() => {});
      await runJob(job);
    }
  } finally {
    running = false;
  }
}

function runJob(job) {
  return new Promise(async (resolve) => {
    const finalPath = path.join(config.downloadDir, job.name);
    const partPath = finalPath + '.part';
    let out = null;
    try {
      await fsp.mkdir(config.downloadDir, { recursive: true });
      // Already complete?
      try {
        const st = await fsp.stat(finalPath);
        if (job.size == null || st.size === job.size) {
          job.received = st.size;
          job.size = st.size;
          job.status = 'skipped';
          return resolve();
        }
      } catch {}

      let offset = 0;
      try {
        offset = (await fsp.stat(partPath)).size;
      } catch {}
      if (job.size != null && offset > job.size) offset = 0;

      job.status = 'downloading';
      job.startedAt = Date.now();
      const headers = offset > 0 ? { Range: `bytes=${offset}-` } : {};
      const [host, port] = config.cameraHost.split(':');

      const req = http.get({ host, port: port || 80, path: encodeURI(decodeURI(job.path)), headers, timeout: 15000 }, (res) => {
        if (res.statusCode !== 200 && res.statusCode !== 206) {
          res.resume();
          return fail(new Error(`HTTP ${res.statusCode}`));
        }
        const resumed = res.statusCode === 206;
        if (!resumed) offset = 0; // server ignored Range — start over
        const len = Number(res.headers['content-length']);
        if (len > 0) job.size = offset + len;
        job.received = offset;

        out = fs.createWriteStream(partPath, { flags: resumed ? 'a' : 'w' });
        let windowBytes = 0;
        let windowStart = Date.now();
        res.on('data', (chunk) => {
          job.received += chunk.length;
          windowBytes += chunk.length;
          const now = Date.now();
          if (now - windowStart >= 1000) {
            job.speed = (windowBytes * 1000) / (now - windowStart);
            windowBytes = 0;
            windowStart = now;
          }
        });
        res.on('error', fail);
        out.on('error', fail);
        res.pipe(out);
        out.on('finish', async () => {
          if (job.status !== 'downloading') return resolve();
          if (job.size != null && job.received < job.size) return fail(new Error('connection closed early'));
          try {
            await fsp.rename(partPath, finalPath);
            job.status = 'done';
            job.speed = 0;
          } catch (e) {
            return fail(e);
          }
          resolve();
        });
      });
      activeReq = { req, job };
      req.on('timeout', () => req.destroy(new Error('timeout (camera not responding)')));
      req.on('error', fail);
    } catch (e) {
      fail(e);
    }

    function fail(err) {
      if (out && !out.closed) out.end(); // keep the .part file so the download can resume
      if (job.status === 'cancelled') return resolve();
      if (job.status === 'done') return resolve();
      job.status = 'error';
      job.error = err.message;
      job.speed = 0;
      resolve();
    }
  }).finally(() => {
    activeReq = null;
  });
}

function cancelAll() {
  for (const j of jobs) if (j.status === 'queued') j.status = 'cancelled';
  if (activeReq) {
    activeReq.job.status = 'cancelled';
    activeReq.req.destroy();
  }
}

function retryFailed() {
  for (const j of jobs) {
    if (j.status === 'error' || j.status === 'cancelled') {
      j.status = 'queued';
      j.error = null;
    }
  }
  pump();
}

function clearFinished() {
  for (let i = jobs.length - 1; i >= 0; i--) {
    if (['done', 'skipped', 'cancelled', 'error'].includes(jobs[i].status)) jobs.splice(i, 1);
  }
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

function sendJson(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}

async function readBody(req) {
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 1e6) throw new Error('body too large');
  }
  return data ? JSON.parse(data) : {};
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.lrv': 'video/mp4', // Insta360 low-res proxy: an ordinary MP4
  '.insv': 'video/mp4',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
};

// Stream a camera file to the browser (for preview), passing Range through.
function proxyCameraFile(req, res, camPath) {
  if (!isAllowedCameraPath(camPath)) return sendJson(res, 400, { error: 'bad path' });
  const [host, port] = config.cameraHost.split(':');
  const headers = {};
  if (req.headers.range) headers.Range = req.headers.range;
  const up = http.get({ host, port: port || 80, path: encodeURI(decodeURI(camPath)), headers, timeout: 15000 }, (cres) => {
    const out = {
      'Content-Type': MIME[path.extname(camPath).toLowerCase()] || cres.headers['content-type'] || 'application/octet-stream',
      'Accept-Ranges': cres.headers['accept-ranges'] || 'bytes',
    };
    for (const h of ['content-length', 'content-range', 'last-modified']) if (cres.headers[h]) out[h] = cres.headers[h];
    res.writeHead(cres.statusCode, out);
    cres.pipe(res);
  });
  up.on('timeout', () => up.destroy(new Error('timeout')));
  up.on('error', (e) => {
    if (!res.headersSent) sendJson(res, 502, { error: e.message });
    else res.destroy();
  });
  req.on('close', () => up.destroy());
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  // Block requests from other websites (DNS rebinding / CSRF): only accept our own origin.
  const origin = req.headers.origin;
  if (origin && origin !== `http://localhost:${PORT}` && origin !== `http://127.0.0.1:${PORT}`) {
    return sendJson(res, 403, { error: 'forbidden origin' });
  }
  const hostHeader = (req.headers.host || '').split(':')[0];
  if (BIND === '127.0.0.1' && !['localhost', '127.0.0.1'].includes(hostHeader)) {
    return sendJson(res, 403, { error: 'forbidden host' });
  }

  try {
    if (p === '/api/status' && req.method === 'GET') {
      try {
        // Any HTTP answer (even 400) means the camera is reachable.
        const r = await cameraFetch('/osc/info', { headers: { Accept: 'application/json' } }, 3000);
        let info = null;
        if (r.ok) {
          try {
            info = await r.json();
          } catch {}
        } else {
          r.body?.cancel().catch(() => {});
        }
        const tcp = tcpSession && !tcpSession.closed ? 'TCP session open' : null;
        return sendJson(res, 200, { connected: true, httpStatus: r.status, info, note: info ? tcp : ['no OSC API', tcp].filter(Boolean).join(', '), config });
      } catch (e) {
        return sendJson(res, 200, { connected: false, error: e.name === 'AbortError' ? 'timeout' : e.message, config });
      }
    }

    if (p === '/api/files' && req.method === 'GET') {
      return sendJson(res, 200, await listFiles());
    }

    if (p === '/api/config' && req.method === 'POST') {
      const body = await readBody(req);
      if (typeof body.cameraHost === 'string' && /^[\w.-]+(:\d{1,5})?$/.test(body.cameraHost.trim())) {
        config.cameraHost = body.cameraHost.trim();
      }
      if (typeof body.downloadDir === 'string' && body.downloadDir.trim()) {
        let d = body.downloadDir.trim();
        if (d.startsWith('~')) d = path.join(os.homedir(), d.slice(1));
        config.downloadDir = path.resolve(d);
      }
      return sendJson(res, 200, { config });
    }

    if (p === '/api/download' && req.method === 'POST') {
      const body = await readBody(req);
      const items = Array.isArray(body.files) ? body.files : [];
      return sendJson(res, 200, { added: enqueue(items) });
    }

    if (p === '/api/jobs' && req.method === 'GET') {
      return sendJson(res, 200, { jobs, downloadDir: config.downloadDir });
    }

    if (p === '/api/cancel' && req.method === 'POST') {
      cancelAll();
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/retry' && req.method === 'POST') {
      retryFailed();
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/clear' && req.method === 'POST') {
      clearFinished();
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/open-folder' && req.method === 'POST') {
      await fsp.mkdir(config.downloadDir, { recursive: true });
      const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
      execFile(cmd, [config.downloadDir], () => {});
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/diagnose' && req.method === 'POST') {
      return sendJson(res, 200, await runDiagnostics());
    }

    if (p === '/api/media' && req.method === 'GET') {
      return proxyCameraFile(req, res, url.searchParams.get('path'));
    }

    // Static files
    if (req.method === 'GET') {
      const rel = p === '/' ? 'index.html' : p.slice(1);
      const file = path.join(PUBLIC_DIR, path.normalize(rel));
      if (!file.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: 'forbidden' });
      try {
        const data = await fsp.readFile(file);
        // no-cache: after an update the browser must not keep an old app.js.
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        return res.end(data);
      } catch {}
    }

    sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
});

server.listen(PORT, BIND, () => {
  console.log(`Insta360 GO transfer UI:  http://localhost:${PORT}`);
  console.log(`Camera host:              ${config.cameraHost}`);
  console.log(`Saving files to:          ${config.downloadDir}`);
});
