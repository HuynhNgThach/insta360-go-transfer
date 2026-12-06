// Minimal client for the Insta360 camera control protocol (TCP port 6666).
//
// Newer Insta360 cameras (GO 3/GO Ultra, ONE RS, X3/X4 …) don't offer OSC.
// Their phone app gets the file list over this TCP protocol, then downloads
// each file over plain HTTP from the camera (http://192.168.42.1/DCIM/...).
//
// Protocol (reverse engineered by github.com/RigacciOrg/insta360-wifi-api):
//   packet  = uint32 LE total length (incl. these 4 bytes) + payload
//   sync    = 06 00 00 "syNceNdinS"   (camera echoes it back)
//   alive   = 05 00 00                (send every ~2 s)
//   message = 04 00 00 | code u16 LE | 02 | seq u24 LE | 80 00 00 | protobuf
//   reply   = same header; code 200 = OK, 500 = error (protobuf Error)
//
// GetFileList (code 13): { 1: media_type enum, 2: start u32, 3: limit u32 }
// GetFileListResp:       { 1: repeated string uri, 2: total_count u32 }
// Error:                 { 1: code enum, 2: message string }

'use strict';

const net = require('node:net');

const PKT_SYNC = Buffer.from([0x06, 0x00, 0x00, ...Buffer.from('syNceNdinS')]);
const PKT_KEEPALIVE = Buffer.from([0x05, 0x00, 0x00]);
const CMD_GET_FILE_LIST = 13;
const MEDIA_VIDEO_AND_PHOTO = 2;
const RESP_OK = 200;
const RESP_ERROR = 500;
const ERROR_CODES = ['UNKNOWN_ERROR', 'UNKNOWN_MSG_CODE', 'UNKNOWN_MSG_PAYLOAD', 'EXECUTE_ERROR', 'OVER_FILE_NUMBER_LIMIT', 'SYSTEM_BUSY'];

// ---------- tiny protobuf helpers ----------
function encVarint(n) {
  const out = [];
  n = Number(n) >>> 0;
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return out;
}

function encFields(fields) {
  // fields: [[fieldNumber, uint]] — only varint fields are needed here.
  const bytes = [];
  for (const [num, val] of fields) bytes.push(...encVarint((num << 3) | 0), ...encVarint(val));
  return Buffer.from(bytes);
}

// Returns { [fieldNumber]: [values] }; varints as numbers, length-delimited as Buffers.
function decFields(buf) {
  const out = {};
  let i = 0;
  const varint = () => {
    let shift = 0;
    let val = 0;
    while (i < buf.length) {
      const b = buf[i++];
      val += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) return val;
      shift += 7;
    }
    throw new Error('truncated varint');
  };
  while (i < buf.length) {
    const key = varint();
    const num = Math.floor(key / 8);
    const type = key & 7;
    let v;
    if (type === 0) v = varint();
    else if (type === 2) {
      const len = varint();
      v = buf.subarray(i, i + len);
      i += len;
    } else if (type === 1) {
      v = buf.subarray(i, i + 8);
      i += 8;
    } else if (type === 5) {
      v = buf.subarray(i, i + 4);
      i += 4;
    } else throw new Error(`unsupported wire type ${type}`);
    (out[num] ||= []).push(v);
  }
  return out;
}

const hex = (b, max = 64) => b.subarray(0, max).toString('hex').replace(/(..)/g, '$1 ').trim() + (b.length > max ? ` … (${b.length} bytes)` : '');

// ---------- session ----------
class InstaSession {
  constructor(host, port = 6666, { log } = {}) {
    this.host = host;
    this.port = port;
    this.log = log || (() => {});
    this.seq = 1;
    this.pending = new Map(); // seq -> { resolve, reject, timer }
    this.buf = Buffer.alloc(0);
    this.synced = false;
    this.closed = false;
  }

  connect(timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      this.sock = sock;
      const t = setTimeout(() => {
        sock.destroy();
        reject(new Error(`TCP ${this.host}:${this.port} connect timeout`));
      }, timeoutMs);
      sock.once('connect', () => {
        clearTimeout(t);
        sock.setNoDelay(true);
        this.send(PKT_SYNC);
        this.send(PKT_KEEPALIVE);
        this.keepalive = setInterval(() => this.send(PKT_KEEPALIVE), 2000);
        // Wait briefly for the camera to echo the sync packet (not all do).
        const syncWait = setTimeout(() => resolve(this), 1500);
        this.onSync = () => {
          clearTimeout(syncWait);
          resolve(this);
        };
      });
      sock.on('data', (d) => this.onData(d));
      sock.on('error', (e) => {
        clearTimeout(t);
        this.shutdown(e);
        reject(e);
      });
      sock.on('close', () => this.shutdown(new Error('camera closed the TCP connection')));
    });
  }

  send(payload) {
    if (this.closed || !this.sock) return;
    const len = Buffer.alloc(4);
    len.writeUInt32LE(payload.length + 4);
    this.sock.write(Buffer.concat([len, payload]));
  }

  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32LE(0);
      if (len < 4 || len > 64 * 1024 * 1024) {
        this.log(`bad packet length ${len}, dropping buffer: ${hex(this.buf)}`);
        this.buf = Buffer.alloc(0);
        return;
      }
      if (this.buf.length < len) return;
      const pkt = this.buf.subarray(4, len);
      this.buf = this.buf.subarray(len);
      this.onPacket(pkt);
    }
  }

  onPacket(pkt) {
    if (pkt.equals(PKT_SYNC)) {
      this.synced = true;
      this.log('recv SYNC');
      this.onSync?.();
      return;
    }
    if (pkt.equals(PKT_KEEPALIVE)) return;
    if (pkt.length < 12) {
      this.log(`recv short packet: ${hex(pkt)}`);
      return;
    }
    const code = pkt.readUInt16LE(3);
    const seq = pkt[6] | (pkt[7] << 8) | (pkt[8] << 16);
    const body = pkt.subarray(12);
    this.log(`recv code=${code} seq=${seq} header=${hex(pkt.subarray(0, 12))} body=${hex(body)}`);
    const p = this.pending.get(seq);
    if (!p) return; // notification (battery, storage, …)
    this.pending.delete(seq);
    clearTimeout(p.timer);
    if (code === RESP_ERROR) {
      const f = decFields(body);
      const ecode = ERROR_CODES[f[1]?.[0]] || `code ${f[1]?.[0]}`;
      const msg = f[2]?.[0]?.toString('utf8') || '';
      p.reject(new Error(`camera error ${ecode}${msg ? ': ' + msg : ''}`));
    } else {
      p.resolve({ code, body });
    }
  }

  request(cmd, body, timeoutMs = 8000) {
    if (this.closed) return Promise.reject(new Error('session closed'));
    const seq = this.seq++ & 0xffffff;
    const header = Buffer.from([0x04, 0x00, 0x00, cmd & 0xff, cmd >> 8, 0x02, seq & 0xff, (seq >> 8) & 0xff, seq >> 16, 0x80, 0x00, 0x00]);
    this.log(`send cmd=${cmd} seq=${seq} body=${hex(body)}`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new Error(`no reply to command ${cmd} within ${timeoutMs / 1000}s`));
      }, timeoutMs);
      this.pending.set(seq, { resolve, reject, timer });
      this.send(Buffer.concat([header, body]));
    });
  }

  async getFileList() {
    const uris = [];
    let total = Infinity;
    const limit = 500;
    for (let start = 0; start < total && start < 50000; start += limit) {
      const { body } = await this.request(CMD_GET_FILE_LIST, encFields([[1, MEDIA_VIDEO_AND_PHOTO], [2, start], [3, limit]]));
      const f = decFields(body);
      const page = (f[1] || []).map((b) => b.toString('utf8'));
      total = typeof f[2]?.[0] === 'number' ? f[2][0] : uris.length + page.length;
      uris.push(...page);
      if (page.length === 0) break;
    }
    return { uris, total: Number.isFinite(total) ? total : uris.length };
  }

  shutdown(err) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.keepalive);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err || new Error('session closed'));
    }
    this.pending.clear();
    this.sock?.destroy();
  }

  close() {
    this.shutdown(new Error('session closed'));
  }
}

module.exports = { InstaSession, encFields, decFields, hex, PKT_SYNC, PKT_KEEPALIVE, CMD_GET_FILE_LIST, RESP_OK, RESP_ERROR };
