'use strict';
// Minimal D-Bus client for the session bus, no dependencies (the Qobuz app
// ships no D-Bus library and its node_modules are Qobuz's, not ours).
// Supports what an MPRIS service needs: SASL EXTERNAL auth over a unix socket
// (path or abstract), method calls/replies/errors and signals, with the full
// D-Bus type system for marshalling.
//
// Values: basic types map to JS numbers/strings/booleans; 'x'/'t' accept a
// number or BigInt (read back as BigInt); arrays are JS arrays; dicts a{..}
// are plain objects (or Maps) when writing and objects when reading; structs
// are arrays; a variant is written as [signature, value] and read as its value.

const net = require('net');
const { EventEmitter } = require('events');

const ALIGN = { y: 1, b: 4, n: 2, q: 2, i: 4, u: 4, x: 8, t: 8, d: 8, h: 4, s: 4, o: 4, g: 1, v: 1, a: 4, '(': 8, '{': 8 };

function typeEnd(sig, i) {
  const c = sig[i];
  if (c === 'a') return typeEnd(sig, i + 1);
  if (c === '(' || c === '{') {
    const close = c === '(' ? ')' : '}';
    let j = i + 1;
    while (sig[j] !== close) {
      if (j >= sig.length) throw new Error(`bad D-Bus signature "${sig}"`);
      j = typeEnd(sig, j);
    }
    return j + 1;
  }
  if (!(c in ALIGN)) throw new Error(`bad D-Bus signature "${sig}"`);
  return i + 1;
}

function splitSig(sig) {
  const out = [];
  for (let i = 0; i < sig.length;) {
    const j = typeEnd(sig, i);
    out.push(sig.slice(i, j));
    i = j;
  }
  return out;
}

class Writer {
  constructor() { this.buf = Buffer.alloc(512); this.len = 0; }
  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    const b = Buffer.alloc(Math.max(this.buf.length * 2, this.len + n));
    this.buf.copy(b, 0, 0, this.len);
    this.buf = b;
  }
  align(n) {
    const p = (n - (this.len % n)) % n;
    this.ensure(p);
    this.buf.fill(0, this.len, this.len + p);
    this.len += p;
  }
  num(size, fn, v) {
    this.align(size);
    this.ensure(size);
    this.buf[fn](v, this.len);
    this.len += size;
  }
  str(v, lenSize) {
    const b = Buffer.from(String(v), 'utf8');
    if (lenSize === 1) this.num(1, 'writeUInt8', b.length);
    else this.num(4, 'writeUInt32LE', b.length);
    this.ensure(b.length + 1);
    b.copy(this.buf, this.len);
    this.buf[this.len + b.length] = 0;
    this.len += b.length + 1;
  }
  write(type, v) {
    switch (type[0]) {
      case 'y': return this.num(1, 'writeUInt8', v & 0xff);
      case 'b': return this.num(4, 'writeUInt32LE', v ? 1 : 0);
      case 'n': return this.num(2, 'writeInt16LE', v);
      case 'q': return this.num(2, 'writeUInt16LE', v);
      case 'i': return this.num(4, 'writeInt32LE', v);
      case 'u': case 'h': return this.num(4, 'writeUInt32LE', v);
      case 'x': return this.num(8, 'writeBigInt64LE', BigInt(typeof v === 'bigint' ? v : Math.trunc(v)));
      case 't': return this.num(8, 'writeBigUInt64LE', BigInt(typeof v === 'bigint' ? v : Math.trunc(v)));
      case 'd': return this.num(8, 'writeDoubleLE', v);
      case 's': case 'o': return this.str(v, 4);
      case 'g': return this.str(v, 1);
      case 'v': this.write('g', v[0]); return this.write(v[0], v[1]);
      case '(': {
        this.align(8);
        splitSig(type.slice(1, -1)).forEach((t, k) => this.write(t, v[k]));
        return;
      }
      case 'a': {
        const elem = type.slice(1);
        this.align(4);
        const lenPos = this.len;
        this.num(4, 'writeUInt32LE', 0);
        this.align(ALIGN[elem[0]]); // padding before the first element isn't counted
        const start = this.len;
        if (elem[0] === '{') {
          const [kt, vt] = splitSig(elem.slice(1, -1));
          for (const [k, val] of v instanceof Map ? v : Object.entries(v)) {
            this.align(8);
            this.write(kt, k);
            this.write(vt, val);
          }
        } else {
          for (const e of v) this.write(elem, e);
        }
        this.buf.writeUInt32LE(this.len - start, lenPos);
        return;
      }
      default: throw new Error(`cannot marshal D-Bus type "${type}"`);
    }
  }
  toBuffer() { return this.buf.subarray(0, this.len); }
}

class Reader {
  // `base` is the message start: alignment is relative to it.
  constructor(buf, pos, base, le) { this.buf = buf; this.pos = pos; this.base = base; this.le = le; }
  align(n) { this.pos += (n - ((this.pos - this.base) % n)) % n; }
  num(size, le, be) {
    this.align(size);
    if (this.pos + size > this.buf.length) throw new Error('truncated D-Bus message');
    const v = this.buf[this.le ? le : be](this.pos);
    this.pos += size;
    return v;
  }
  str(lenSize) {
    const n = lenSize === 1 ? this.num(1, 'readUInt8', 'readUInt8') : this.num(4, 'readUInt32LE', 'readUInt32BE');
    const s = this.buf.toString('utf8', this.pos, this.pos + n);
    this.pos += n + 1;
    return s;
  }
  read(type) {
    switch (type[0]) {
      case 'y': return this.num(1, 'readUInt8', 'readUInt8');
      case 'b': return this.num(4, 'readUInt32LE', 'readUInt32BE') !== 0;
      case 'n': return this.num(2, 'readInt16LE', 'readInt16BE');
      case 'q': return this.num(2, 'readUInt16LE', 'readUInt16BE');
      case 'i': return this.num(4, 'readInt32LE', 'readInt32BE');
      case 'u': case 'h': return this.num(4, 'readUInt32LE', 'readUInt32BE');
      case 'x': return this.num(8, 'readBigInt64LE', 'readBigInt64BE');
      case 't': return this.num(8, 'readBigUInt64LE', 'readBigUInt64BE');
      case 'd': return this.num(8, 'readDoubleLE', 'readDoubleBE');
      case 's': case 'o': return this.str(4);
      case 'g': return this.str(1);
      case 'v': return this.read(this.read('g'));
      case '(': this.align(8); return splitSig(type.slice(1, -1)).map((t) => this.read(t));
      case 'a': {
        const elem = type.slice(1);
        const n = this.num(4, 'readUInt32LE', 'readUInt32BE');
        this.align(ALIGN[elem[0]]);
        const end = this.pos + n;
        if (elem[0] === '{') {
          const [kt, vt] = splitSig(elem.slice(1, -1));
          const out = {};
          while (this.pos < end) { this.align(8); const k = this.read(kt); out[k] = this.read(vt); }
          return out;
        }
        const out = [];
        while (this.pos < end) out.push(this.read(elem));
        return out;
      }
      default: throw new Error(`cannot unmarshal D-Bus type "${type}"`);
    }
  }
}

const TYPE = { METHOD_CALL: 1, METHOD_RETURN: 2, ERROR: 3, SIGNAL: 4 };
const FLAG_NO_REPLY = 1;
const FIELD = { path: 1, interface: 2, member: 3, errorName: 4, replySerial: 5, destination: 6, sender: 7, signature: 8 };
const FIELD_SIG = { 1: 'o', 2: 's', 3: 's', 4: 's', 5: 'u', 6: 's', 7: 's', 8: 'g', 9: 'u' };
const FIELD_NAME = Object.fromEntries(Object.entries(FIELD).map(([k, v]) => [v, k]));

function encode(msg, serial) {
  const body = new Writer();
  const sig = msg.signature || '';
  splitSig(sig).forEach((t, k) => body.write(t, msg.body[k]));
  const h = new Writer();
  h.write('y', 0x6c); // 'l' little-endian
  h.write('y', msg.type);
  h.write('y', msg.flags || 0);
  h.write('y', 1);
  h.write('u', body.len);
  h.write('u', serial);
  const fields = [];
  for (const [name, code] of Object.entries(FIELD)) {
    if (name === 'signature' ? sig : msg[name] != null) fields.push([code, [FIELD_SIG[code], name === 'signature' ? sig : msg[name]]]);
  }
  h.write('a(yv)', fields);
  h.align(8);
  return Buffer.concat([h.toBuffer(), body.toBuffer()]);
}

// Returns [message, bytesConsumed] or null if `buf` doesn't hold a whole message.
function decode(buf) {
  if (buf.length < 16) return null;
  const le = buf[0] === 0x6c;
  if (!le && buf[0] !== 0x42) throw new Error('bad D-Bus endianness marker');
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const bodyLen = u32(4);
  const fieldsLen = u32(12);
  const bodyStart = 16 + fieldsLen + ((8 - ((16 + fieldsLen) % 8)) % 8);
  const total = bodyStart + bodyLen;
  if (buf.length < total) return null;
  const msg = { type: buf[1], flags: buf[2], serial: u32(8) };
  const r = new Reader(buf, 12, 0, le);
  for (const [code, value] of r.read('a(yv)')) if (FIELD_NAME[code]) msg[FIELD_NAME[code]] = value;
  msg.signature = msg.signature || '';
  const br = new Reader(buf.subarray(0, total), bodyStart, bodyStart, le);
  msg.body = splitSig(msg.signature).map((t) => br.read(t));
  return [msg, total];
}

function parseAddress(addr) {
  for (const entry of String(addr || '').split(';')) {
    const m = /^unix:(.*)$/.exec(entry.trim());
    if (!m) continue;
    const kv = {};
    for (const part of m[1].split(',')) {
      const i = part.indexOf('=');
      if (i > 0) kv[part.slice(0, i)] = decodeURIComponent(part.slice(i + 1));
    }
    if (kv.path) return kv.path;
    if (kv.abstract) return '\0' + kv.abstract; // Linux abstract socket namespace
  }
  return null;
}

function sessionBusPath() {
  const fromEnv = parseAddress(process.env.DBUS_SESSION_BUS_ADDRESS);
  if (fromEnv) return fromEnv;
  if (process.env.XDG_RUNTIME_DIR) return `${process.env.XDG_RUNTIME_DIR}/bus`;
  return null;
}

class DBusError extends Error {
  constructor(name, message) { super(message || name); this.name = name; }
}

class Bus extends EventEmitter {
  constructor(sock) {
    super();
    this.sock = sock;
    this.serial = 0;
    this.pending = new Map();
    this.rx = Buffer.alloc(0);
    this.name = null;
    sock.on('data', (d) => this.onData(d));
    sock.on('error', (e) => this.emit('error', e));
    sock.on('close', () => {
      for (const p of this.pending.values()) p.reject(new Error('D-Bus connection closed'));
      this.pending.clear();
      this.emit('close');
    });
  }

  static connect(path = sessionBusPath(), timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      if (!path) return reject(new Error('no D-Bus session bus address'));
      const sock = net.createConnection(path);
      let buf = '';
      const timer = setTimeout(() => fail(new Error('D-Bus auth timeout')), timeoutMs);
      const fail = (e) => { clearTimeout(timer); sock.destroy(); reject(e); };
      sock.once('error', fail);
      sock.once('connect', () => {
        const uid = Buffer.from(String(process.getuid())).toString('hex');
        sock.write(`\0AUTH EXTERNAL ${uid}\r\n`);
      });
      const onAuth = (d) => {
        buf += d.toString('latin1');
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        if (!line.startsWith('OK ')) return fail(new Error(`D-Bus auth rejected: ${line}`));
        clearTimeout(timer);
        sock.off('data', onAuth);
        sock.off('error', fail);
        sock.write('BEGIN\r\n');
        const bus = new Bus(sock);
        const rest = Buffer.from(buf.slice(nl + 2), 'latin1');
        if (rest.length) bus.onData(rest);
        bus.call({ destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', interface: 'org.freedesktop.DBus', member: 'Hello' })
          .then(([name]) => { bus.name = name; resolve(bus); }, (e) => { sock.destroy(); reject(e); });
      };
      sock.on('data', onAuth);
    });
  }

  send(msg) {
    const serial = ++this.serial;
    this.sock.write(encode(msg, serial));
    return serial;
  }

  call(msg) {
    return new Promise((resolve, reject) => {
      const serial = this.send({ ...msg, type: TYPE.METHOD_CALL });
      this.pending.set(serial, { resolve, reject });
    });
  }

  signal(path, iface, member, signature, body) {
    this.send({ type: TYPE.SIGNAL, path, interface: iface, member, signature, body });
  }

  reply(call, signature = '', body = []) {
    if (call.flags & FLAG_NO_REPLY) return;
    this.send({ type: TYPE.METHOD_RETURN, replySerial: call.serial, destination: call.sender, signature, body });
  }

  replyError(call, errorName, text = '') {
    if (call.flags & FLAG_NO_REPLY) return;
    this.send({ type: TYPE.ERROR, replySerial: call.serial, destination: call.sender, errorName, signature: 's', body: [text] });
  }

  onData(d) {
    this.rx = this.rx.length ? Buffer.concat([this.rx, d]) : d;
    for (;;) {
      let res;
      try {
        res = decode(this.rx);
      } catch (e) {
        this.emit('error', e);
        this.sock.destroy();
        return;
      }
      if (!res) return;
      const [msg, n] = res;
      this.rx = this.rx.subarray(n);
      this.dispatch(msg);
    }
  }

  dispatch(msg) {
    if (msg.type === TYPE.METHOD_RETURN || msg.type === TYPE.ERROR) {
      const p = this.pending.get(msg.replySerial);
      if (!p) return;
      this.pending.delete(msg.replySerial);
      if (msg.type === TYPE.METHOD_RETURN) p.resolve(msg.body);
      else p.reject(new DBusError(msg.errorName, msg.body[0]));
    } else if (msg.type === TYPE.METHOD_CALL) {
      this.emit('call', msg);
    } else if (msg.type === TYPE.SIGNAL) {
      this.emit('signal', msg);
    }
  }

  close() { this.sock.end(); }
}

module.exports = { Bus, DBusError, encode, decode, splitSig, parseAddress, sessionBusPath };
