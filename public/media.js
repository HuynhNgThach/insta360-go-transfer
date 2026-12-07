'use strict';
// Thumbnails and hover previews for camera files.
//
// Thumbnails: when a card scrolls into view, a hidden <video> (or <img>) loads
// the file through /api/media, grabs one frame onto a canvas, and stores the
// small JPEG in IndexedDB. Next visits show it instantly with no camera traffic.
// Videos use their low-res LRV proxy when the camera recorded one.
//
// Hover preview: hovering a video card for a moment plays it muted in place,
// like YouTube. Leaving the card stops it and aborts the download.

const mediaUrl = (p) => '/api/media?path=' + encodeURIComponent(p);

function fmtDuration(sec) {
  if (!isFinite(sec) || sec <= 0) return '';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

// ---------- IndexedDB cache ----------
const thumbDb = (() => {
  let dbp = null;
  const open = () =>
    (dbp ||= new Promise((resolve) => {
      const req = indexedDB.open('go-ultra-transfer', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('thumbs');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null); // private mode etc.: work without cache
    }));
  return {
    async get(key) {
      const db = await open();
      if (!db) return null;
      return new Promise((resolve) => {
        const r = db.transaction('thumbs').objectStore('thumbs').get(key);
        r.onsuccess = () => resolve(r.result || null);
        r.onerror = () => resolve(null);
      });
    },
    async put(key, value) {
      const db = await open();
      if (!db) return;
      db.transaction('thumbs', 'readwrite').objectStore('thumbs').put(value, key);
    },
  };
})();

// ---------- thumbnails ----------
const Thumbs = (() => {
  const THUMB_W = 480;
  const THUMB_H = 270;
  const mem = new Map(); // key -> { url, duration, failed }
  const waiting = new Map(); // key -> [{ el, file }]
  const queue = []; // keys, in order of appearance
  let running = 0;
  let busy = false; // downloads active: be gentle with the camera's WiFi

  const keyOf = (f) => `${f.path}|${f.size ?? ''}`;
  const canThumb = (f) => f.type === 'video' || f.type === 'proxy' || /\.(jpe?g|png)$/i.test(f.name);

  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        io.unobserve(e.target);
        request(e.target, e.target._file);
      }
    },
    { rootMargin: '300px' },
  );

  function observe(el, file) {
    if (!canThumb(file)) return paint(el, { failed: true });
    const hit = mem.get(keyOf(file));
    if (hit) return paint(el, hit);
    el._file = file;
    io.observe(el);
  }

  async function request(el, file) {
    const key = keyOf(file);
    if (mem.has(key)) return paint(el, mem.get(key));
    if (waiting.has(key)) return waiting.get(key).push(el);
    waiting.set(key, [el]);
    const cached = await thumbDb.get(key);
    if (cached?.blob) return finish(key, { url: URL.createObjectURL(cached.blob), duration: cached.duration });
    queue.push({ key, file });
    pump();
  }

  function pump() {
    const limit = busy ? 1 : 2;
    while (running < limit && queue.length) {
      const { key, file } = queue.shift();
      running++;
      capture(file)
        .then(async ({ blob, duration }) => {
          await thumbDb.put(key, { blob, duration });
          finish(key, { url: URL.createObjectURL(blob), duration });
        })
        .catch(() => finish(key, { failed: true }))
        .finally(() => {
          running--;
          pump();
        });
    }
  }

  function finish(key, result) {
    mem.set(key, result);
    for (const el of waiting.get(key) || []) paint(el, result);
    waiting.delete(key);
  }

  // el is a .thumb container holding .thumb-img, .thumb-ph, optional .dur
  function paint(el, r) {
    const img = el.querySelector('.thumb-img');
    if (r.url && img) {
      img.src = r.url;
      img.hidden = false;
      el.classList.add('has-thumb');
    }
    if (r.failed) el.classList.add('no-thumb');
    const dur = el.querySelector('.dur');
    const d = fmtDuration(r.duration);
    if (dur && d) {
      dur.textContent = d;
      dur.hidden = false;
    }
  }

  function drawCover(src, sw, sh) {
    const c = document.createElement('canvas');
    c.width = THUMB_W;
    c.height = THUMB_H;
    const ctx = c.getContext('2d');
    const scale = Math.max(THUMB_W / sw, THUMB_H / sh);
    const w = sw * scale;
    const h = sh * scale;
    ctx.drawImage(src, (THUMB_W - w) / 2, (THUMB_H - h) / 2, w, h);
    return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob'))), 'image/jpeg', 0.78));
  }

  function capture(file) {
    return file.type === 'video' || file.type === 'proxy' ? captureVideo(file) : captureImage(file);
  }

  function captureVideo(file) {
    return new Promise((resolve, reject) => {
      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.preload = 'metadata';
      let duration = 0;
      const cleanup = () => {
        clearTimeout(timer);
        v.removeAttribute('src');
        v.load(); // aborts the request to the camera
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('timeout'));
      }, 30000);
      v.addEventListener('loadedmetadata', () => {
        duration = v.duration;
        // A frame a little way in looks more like the clip than frame 0.
        v.currentTime = isFinite(v.duration) && v.duration > 0 ? Math.min(1.5, v.duration / 3) : 0.5;
      });
      v.addEventListener('seeked', async () => {
        try {
          const blob = await drawCover(v, v.videoWidth, v.videoHeight);
          cleanup();
          resolve({ blob, duration });
        } catch (e) {
          cleanup();
          reject(e);
        }
      });
      v.addEventListener('error', () => {
        cleanup();
        reject(new Error('video error'));
      });
      v.src = mediaUrl(file.proxyPath || file.path);
    });
  }

  function captureImage(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const timer = setTimeout(() => {
        img.src = '';
        reject(new Error('timeout'));
      }, 60000);
      img.onload = async () => {
        clearTimeout(timer);
        try {
          resolve({ blob: await drawCover(img, img.naturalWidth, img.naturalHeight), duration: 0 });
        } catch (e) {
          reject(e);
        }
      };
      img.onerror = () => {
        clearTimeout(timer);
        reject(new Error('image error'));
      };
      img.src = mediaUrl(file.path);
    });
  }

  return {
    observe,
    setBusy(b) {
      busy = b;
      pump();
    },
  };
})();

// ---------- hover preview ----------
const HoverPreview = (() => {
  const DELAY_MS = 350;
  let timer = null;
  let current = null; // { thumb, video }

  function stop() {
    clearTimeout(timer);
    if (!current) return;
    const { thumb, video } = current;
    thumb.classList.remove('playing');
    video.pause();
    video.removeAttribute('src');
    video.load(); // abort the camera request
    video.remove();
    const bar = thumb.querySelector('.hover-bar > i');
    if (bar) bar.style.width = '0';
    current = null;
  }

  function start(thumb, file) {
    stop();
    const video = document.createElement('video');
    video.className = 'hover-video';
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.src = mediaUrl(file.proxyPath || file.path);
    const bar = thumb.querySelector('.hover-bar > i');
    video.addEventListener('playing', () => thumb.classList.add('playing'));
    video.addEventListener('timeupdate', () => {
      if (bar && video.duration) bar.style.width = `${(video.currentTime / video.duration) * 100}%`;
    });
    thumb.querySelector('.thumb-media').appendChild(video);
    current = { thumb, video };
    video.play().catch(() => {});
  }

  // Delegated: works for cards added later.
  function attach(container, fileFor) {
    // Hovering anywhere on the card (thumbnail or title) plays it.
    container.addEventListener('mouseover', (e) => {
      const card = e.target.closest('.card');
      if (!card || card.contains(e.relatedTarget)) return;
      const thumb = card.querySelector('.thumb[data-video]');
      const file = thumb && fileFor(thumb);
      if (!file) return;
      clearTimeout(timer);
      timer = setTimeout(() => start(thumb, file), DELAY_MS);
    });
    container.addEventListener('mouseout', (e) => {
      const card = e.target.closest('.card');
      if (!card || card.contains(e.relatedTarget)) return;
      clearTimeout(timer);
      if (current && card.contains(current.thumb)) stop();
    });
  }

  return { attach, stop };
})();

window.Thumbs = Thumbs;
window.HoverPreview = HoverPreview;
window.fmtDuration = fmtDuration;
