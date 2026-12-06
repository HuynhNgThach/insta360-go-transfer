#!/usr/bin/env node
// Fake Insta360 camera for testing the UI without the real device.
// Implements /osc/info, /osc/state, camera.listFiles, and serves files under
// /DCIM/Camera01/ with Range support and a throttled transfer speed.
//
//   node mock-camera.js            # listens on 127.0.0.1:8642
//   CAMERA_HOST=127.0.0.1:8642 node server.js

'use strict';

const http = require('node:http');

const PORT = Number(process.env.MOCK_PORT || 8642);
const SPEED = Number(process.env.MOCK_SPEED || 12 * 1024 * 1024); // bytes/sec
const MB = 1024 * 1024;

const FILES = [
  ['VID_20261205_101500_00_001.mp4', 180 * MB, '2026:12:05 10:15:00+01:00'],
  ['LRV_20261205_101500_01_001.lrv', 22 * MB, '2026:12:05 10:15:00+01:00'],
  ['VID_20261205_143012_00_002.mp4', 95 * MB, '2026:12:05 14:30:12+01:00'],
  ['LRV_20261205_143012_01_002.lrv', 12 * MB, '2026:12:05 14:30:12+01:00'],
  ['IMG_20261205_150101_00_003.jpg', 6 * MB, '2026:12:05 15:01:01+01:00'],
  ['IMG_20261206_090000_00_004.jpg', 5 * MB, '2026:12:06 09:00:00+01:00'],
  ['VID_20261206_091530_00_005.mp4', 40 * MB, '2026:12:06 09:15:30+01:00'],
].map(([name, size, dateTimeZone]) => ({
  name,
  size,
  dateTimeZone,
  fileUrl: `http://192.168.42.1:80/DCIM/Camera01/${name}`,
  width: name.endsWith('.jpg') ? 4000 : 3840,
  height: name.endsWith('.jpg') ? 3000 : 2160,
}));

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

// Deterministic byte at position i so resumed downloads stay consistent.
function fill(buf, start) {
  for (let i = 0; i < buf.length; i++) buf[i] = (start + i) * 31 & 0xff;
}

function serveFile(req, res, f) {
  let start = 0;
  let end = f.size - 1;
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  if (m) {
    start = Number(m[1]);
    if (m[2]) end = Math.min(end, Number(m[2]));
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${f.size}` });
      return res.end();
    }
    res.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${f.size}`,
      'Accept-Ranges': 'bytes',
    });
  } else {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': f.size, 'Accept-Ranges': 'bytes' });
  }
  if (req.method === 'HEAD') return res.end();

  const chunk = 256 * 1024;
  const tick = Math.max(5, Math.round((chunk / SPEED) * 1000));
  let pos = start;
  const timer = setInterval(() => {
    if (pos > end) {
      clearInterval(timer);
      return res.end();
    }
    const n = Math.min(chunk, end - pos + 1);
    const buf = Buffer.allocUnsafe(n);
    fill(buf, pos);
    pos += n;
    res.write(buf);
  }, tick);
  res.on('close', () => clearInterval(timer));
}

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);

    // MOCK_STRICT=1 behaves like a real GO Ultra: no OSC (400 "1000" everywhere),
    // folders forbidden (403), only files under /DCIM/ downloadable.
    if (process.env.MOCK_STRICT) {
      const fm = /^\/DCIM\/Camera01\/([^/]+)$/.exec(p);
      const ff = fm && FILES.find((x) => x.name === fm[1]);
      if (ff) return serveFile(req, res, ff);
      res.writeHead(p.startsWith('/DCIM') ? 403 : 400, { 'Content-Type': 'text/plain' });
      return res.end(p.startsWith('/DCIM') ? '' : '1000');
    }

    if (p === '/osc/info') {
      return json(res, 200, {
        manufacturer: 'Insta360',
        model: process.env.MOCK_MODEL || 'GO Ultra (mock)',
        serialNumber: 'MOCK000001',
        firmwareVersion: '1.0.0-mock',
        api: ['/osc/info', '/osc/state', '/osc/commands/execute'],
        apiLevel: [2],
      });
    }

    if (p === '/osc/state') {
      return json(res, 200, { state: { batteryLevel: 0.82, storageUri: 'http://192.168.42.1:80/DCIM/Camera01/' } });
    }

    if (p === '/osc/commands/execute' && req.method === 'POST') {
      let body = '';
      for await (const c of req) body += c;
      const cmd = JSON.parse(body || '{}');
      if (cmd.name === 'camera.listFiles') {
        const start = cmd.parameters?.startPosition || 0;
        const count = cmd.parameters?.entryCount || 50;
        return json(res, 200, {
          name: cmd.name,
          state: 'done',
          results: { entries: FILES.slice(start, start + count), totalEntries: FILES.length },
        });
      }
      return json(res, 200, { name: cmd.name, state: 'error', error: { code: 'unknownCommand', message: 'not mocked' } });
    }

    const m = /^\/DCIM\/Camera01\/([^/]+)$/.exec(p);
    const f = m && FILES.find((x) => x.name === m[1]);
    if (f) return serveFile(req, res, f);

    res.writeHead(404);
    res.end('not found');
  })
  .listen(PORT, '127.0.0.1', () => console.log(`Mock Insta360 camera on http://127.0.0.1:${PORT}`));

// ---------------------------------------------------------------------------
// TCP control protocol mock (port 6666 on a real camera): sync, keepalive,
// GetFileList. See insta-tcp.js for the packet format.
// ---------------------------------------------------------------------------
const net = require('node:net');
const { encFields, decFields, PKT_SYNC, PKT_KEEPALIVE, CMD_GET_FILE_LIST } = require('./insta-tcp');
const TCP_PORT = Number(process.env.MOCK_TCP_PORT || 6666);

function frame(payload) {
  const len = Buffer.alloc(4);
  len.writeUInt32LE(payload.length + 4);
  return Buffer.concat([len, payload]);
}

function encString(num, s) {
  const b = Buffer.from(s);
  return Buffer.concat([Buffer.from([(num << 3) | 2, b.length]), b]); // names < 128 bytes
}

net
  .createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4 && buf.length >= buf.readUInt32LE(0)) {
        const len = buf.readUInt32LE(0);
        const pkt = buf.subarray(4, len);
        buf = buf.subarray(len);
        if (pkt.equals(PKT_SYNC)) sock.write(frame(PKT_SYNC));
        else if (pkt.equals(PKT_KEEPALIVE)) sock.write(frame(PKT_KEEPALIVE));
        else if (pkt.length >= 12 && pkt.readUInt16LE(3) === CMD_GET_FILE_LIST) {
          const f = decFields(pkt.subarray(12));
          const start = f[2]?.[0] || 0;
          const limit = f[3]?.[0] || 500;
          const page = FILES.slice(start, start + limit);
          const body = Buffer.concat([
            ...page.map((x) => encString(1, `/mnt/sdcard/DCIM/Camera01/${x.name}`)),
            encFields([[2, FILES.length]]),
          ]);
          const hdr = Buffer.from(pkt.subarray(0, 12));
          hdr.writeUInt16LE(200, 3);
          sock.write(frame(Buffer.concat([hdr, body])));
        }
      }
    });
  })
  .listen(TCP_PORT, '127.0.0.1', () => console.log(`Mock TCP control port on 127.0.0.1:${TCP_PORT}`));
