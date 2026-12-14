'use strict';

/* SDR decode relay
   Serves the decoder UI and reverse-proxies a WebSDR receiver (HTTP + WS)
   so its page becomes same-origin with our UI, and exposes /asr backed by
   whisper.cpp.  Usage: node relay.js [port]  (default 8791) */

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PORT = Number(process.argv[2] || process.env.PORT || 8791);
const TARGET_HOST = process.env.SDR_HOST || 'websdr.ewi.utwente.nl';
const TARGET_PORT = Number(process.env.SDR_PORT || 8901);
const TARGET_ORIGIN = 'http://' + TARGET_HOST + ':' + TARGET_PORT;
const ROOT = __dirname;

const WHISPER_BIN = process.env.WHISPER_BIN || 'C:\\Work\\whisper.cpp\\build-vulkan\\bin\\whisper-cli.exe';
const WHISPER_MODEL = process.env.WHISPER_MODEL || 'C:\\Work\\gguf\\whisper\\ggml-large-v3-turbo.bin';

const ASR_MAX_BYTES = 32 * 1024 * 1024;
const ASR_TIMEOUT_MS = 300000;
const WS_HEADER_MAX = 1024 * 1024;

const STATIC = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/app.js', 'app.js'],
  ['/style.css', 'style.css'],
  ['/cw.js', 'cw.js'],
  ['/rtty.js', 'rtty.js'],
  ['/tap.js', 'tap.js'],
  ['/util.js', 'util.js'],
  ['/wf.js', 'wf.js'],
  ['/iq.js', 'iq.js'],
  ['/cw-worker.js', 'cw-worker.js'],
]);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

/* ---------- static ---------- */

function serveStatic(pathname, res) {
  const name = STATIC.get(pathname);
  if (!name) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  const file = path.join(ROOT, name);
  const rel = path.relative(ROOT, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  let body;
  try {
    body = fs.readFileSync(file);
  } catch (e) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/* ---------- proxy ---------- */

function upstreamPath(url) {
  if (url === '/sdr' || url.startsWith('/sdr/')) {
    const p = url.slice(4);
    return p === '' ? '/' : p;
  }
  return url;
}

function proxyHttp(req, res) {
  const headers = Object.assign({}, req.headers);
  headers.host = TARGET_HOST + ':' + TARGET_PORT;
  /* never leak our own cookies or credentials to the remote receiver */
  delete headers.cookie;
  delete headers.authorization;
  delete headers['accept-encoding'];

  const preq = http.request({
    host: TARGET_HOST,
    port: TARGET_PORT,
    method: req.method,
    path: upstreamPath(req.url),
    headers,
  }, (pres) => {
    const h = Object.assign({}, pres.headers);
    delete h['content-length'];
    delete h['transfer-encoding'];
    delete h['content-security-policy'];
    delete h['x-frame-options'];
    delete h['set-cookie'];

    if (String(h['content-type'] || '').includes('text/html')) {
      const chunks = [];
      pres.on('data', (c) => chunks.push(c));
      pres.on('end', () => {
        let html = Buffer.concat(chunks).toString('utf8');
        /* the receiver page breaks out of frames; we embed it on purpose */
        html = html.replace(/<script>\s*if\s*\(top\s*!=\s*self\)[^<]*<\/script>/i, '');
        /* our audio tap must be installed before the receiver's own scripts */
        const tapTag = '<script src="/tap.js"></script>';
        if (/^<!doctype[^>]*>/i.test(html)) {
          html = html.replace(/^(<!doctype[^>]*>)/i, (m) => m + tapTag);
        } else if (/<head[^>]*>/i.test(html)) {
          html = html.replace(/<head[^>]*>/i, (m) => m + tapTag);
        } else {
          html = tapTag + html;
        }
        const buf = Buffer.from(html, 'utf8');
        h['content-length'] = buf.length;
        res.writeHead(pres.statusCode, h);
        res.end(buf);
      });
      pres.on('error', () => res.destroy());
    } else {
      res.writeHead(pres.statusCode, h);
      pres.pipe(res);
    }
  });

  preq.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('relay: upstream error');
    } else {
      res.destroy();
    }
  });
  req.on('error', () => preq.destroy());
  req.pipe(preq);
}

/* ---------- /asr ---------- */

function json(res, status, payload) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;             /* same-origin fetch sends none */
  const host = req.headers.host || '';
  return origin === 'http://' + host || origin === 'https://' + host;
}

function handleAsr(req, res) {
  if (!originAllowed(req)) {
    json(res, 403, { ok: false, error: 'origin not allowed' });
    req.resume();
    return;
  }

  const chunks = [];
  let total = 0;
  let aborted = false;

  req.on('data', (c) => {
    if (aborted) return;
    total += c.length;
    if (total > ASR_MAX_BYTES) {
      aborted = true;
      json(res, 413, { ok: false, error: 'payload too large' });
      req.destroy();
      return;
    }
    chunks.push(c);
  });

  req.on('error', () => { aborted = true; });

  req.on('end', () => {
    if (aborted) return;
    const buf = Buffer.concat(chunks);
    if (buf.length < 44) {
      json(res, 400, { ok: false, error: 'empty or truncated wav' });
      return;
    }

    let tmp;
    try {
      tmp = path.join(os.tmpdir(), 'asr-' + process.pid + '-' + Date.now() + '.wav');
      fs.writeFileSync(tmp, buf);
    } catch (e) {
      json(res, 500, { ok: false, error: 'temp file: ' + e.message });
      return;
    }

    const cleanup = () => { try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ } };
    const t0 = Date.now();
    let child;
    try {
      child = spawn(WHISPER_BIN, ['-m', WHISPER_MODEL, '-l', 'auto', '-f', tmp, '-nt']);
    } catch (e) {
      cleanup();
      json(res, 502, { ok: false, error: 'spawn: ' + e.message });
      return;
    }

    let stdout = '';
    let stderr = '';
    let finished = false;
    const finish = (payload) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      cleanup();
      json(res, 200, payload);
    };

    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) { /* ignore */ }
      finish({ ok: false, error: 'timeout', text: '', language: null, ms: Date.now() - t0 });
    }, ASR_TIMEOUT_MS);

    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });

    child.on('error', (e) => {
      finish({ ok: false, error: e.message, text: '', language: null, ms: Date.now() - t0 });
    });

    child.on('close', (code) => {
      const lm = /auto-detected language:\s*([a-z]{2,3})\s*\(p\s*=\s*([0-9.]+)\)/i.exec(stderr);
      const text = stdout.split('\n').map((s) => s.trim()).filter(Boolean).join(' ');
      finish({
        ok: code === 0,
        error: code === 0 ? undefined : 'whisper exit ' + code,
        language: lm ? lm[1] : null,
        langProb: lm ? Number(lm[2]) : null,
        text,
        ms: Date.now() - t0,
      });
    });
  });
}

/* ---------- own waterfall: /wf ---------- */

/* RLE tables from the receiver's own decoder (format 10): run length and the
   number of bits each code occupies */
const GA = Buffer.from(
  'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH//////////////////////////////////////////wMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMD/f39/f39/f39/f39/f39/QUFBwcJCw0P+/v5+ff18/EBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB/////////////////////////////////////////////////////////////////////////////////////wMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMD/f39/f39/f39/f39/f39/f39/f39/f39/f39/f39/f0FBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBfv7+/v7+/v7+/v7+/v7+/sHBwkJCwsND/n59/f19fPx',
  'base64'
);
const HA = Buffer.from(
  'AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDBAQEBAQEBAQEBAQEBAQEBAcHBwcICAgIBwcHBwgICAgCAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwQEBAQEBAQEBAQEBAQEBAQHBwcHBwcICAcHBwcHBwgI',
  'base64'
).subarray(0, 384);

function sign8(v) {
  return v > 127 ? v - 256 : v;
}

function decodeRow(data, prev, adaptive) {
  const out = prev;
  let r = 0;
  let n = 0;
  let f = 0;
  let j = 0;
  let q = 0;

  while (f < 1024) {
    if (j >= data.length) break;
    const b0 = data[j];
    const b1 = j + 1 < data.length ? data[j + 1] : 0;
    let p = ((b0 << 8) | b1) << q;
    r = 0;
    let m = 1;

    if (p & 32768) {
      const idx = 128 * n + ((p & 32512) >> 8);
      r = idx < GA.length ? sign8(GA[idx]) : 0;
      m = idx < HA.length ? HA[idx] : 1;
    }

    q += m;
    while (q >= 8) {
      q -= 8;
      j++;
    }

    if (r === 1 || r === -1) n = 1;
    else if (r > 1 || r < -1) n = 2;
    else n = 0;

    r <<= 4;
    let v = out[f] + r;
    if (r === 16 || r === -16) v = out[f] + (r >> adaptive[f]);
    out[f] = v < 0 ? 0 : v > 255 ? 255 : v;

    if (r === 0) {
      if (adaptive[f] < 4) adaptive[f]++;
    } else {
      adaptive[f] = 0;
    }
    f++;
  }
  return out;
}

function wsFrame(payload, opcode) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/* client → server frames must be masked */
function wsFrameMasked(payload, opcode) {
  const len = payload.length;
  const mask = crypto.randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

function wsParse(buf) {
  const frames = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const b0 = buf[off];
    let len = buf[off + 1] & 0x7f;
    let hdr = 2;
    if (len === 126) {
      if (off + 4 > buf.length) break;
      len = buf.readUInt16BE(off + 2);
      hdr = 4;
    } else if (len === 127) {
      if (off + 10 > buf.length) break;
      len = Number(buf.readBigUInt64BE(off + 2));
      hdr = 10;
    }
    if (off + hdr + len > buf.length) break;
    frames.push({ opcode: b0 & 0x0f, payload: buf.subarray(off + hdr, off + hdr + len) });
    off += hdr + len;
  }
  return [frames, buf.subarray(off)];
}

/* same, but for frames coming from the browser (masked) */
function wsParseClient(buf) {
  const frames = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const b0 = buf[off];
    const b1 = buf[off + 1];
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let hdr = 2;
    if (len === 126) {
      if (off + 4 > buf.length) break;
      len = buf.readUInt16BE(off + 2);
      hdr = 4;
    } else if (len === 127) {
      if (off + 10 > buf.length) break;
      len = Number(buf.readBigUInt64BE(off + 2));
      hdr = 10;
    }
    const total = hdr + (masked ? 4 : 0) + len;
    if (off + total > buf.length) break;

    let payload;
    if (masked) {
      payload = Buffer.alloc(len);
      const m = off + hdr;
      const d = m + 4;
      for (let i = 0; i < len; i++) payload[i] = buf[d + i] ^ buf[m + (i & 3)];
    } else {
      payload = buf.subarray(off + hdr, off + hdr + len);
    }
    frames.push({ opcode: b0 & 0x0f, payload });
    off += total;
  }
  return [frames, buf.subarray(off)];
}

function handleWfUpgrade(req, socket) {
  socket.on('error', () => {});

  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }

  const accept = crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );

  const qs = new URLSearchParams(req.url.split('?')[1] || '');
  const width = 1024;
  let view = {
    zoom: Math.max(0, Math.min(10, Math.floor(Number(qs.get('zoom')) || 0))),
    start: Math.max(0, Math.floor(Number(qs.get('start')) || 0)),
  };

  const upstreamPath = '/~~waterstream0?format=10&width=' + width +
    '&zoom=' + view.zoom + '&start=' + view.start;

  let upBuf = Buffer.alloc(0);
  let clientBuf = Buffer.alloc(0);
  let prev = new Uint8Array(width);
  let adaptive = new Uint8Array(width);
  let closed = false;
  let upstreamReady = false;

  const upstream = net.connect(TARGET_PORT, TARGET_HOST, () => {
    upstream.write(
      'GET ' + upstreamPath + ' HTTP/1.1\r\n' +
      'Host: ' + TARGET_HOST + ':' + TARGET_PORT + '\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Key: ' + crypto.randomBytes(16).toString('base64') + '\r\n' +
      'Sec-WebSocket-Version: 13\r\n' +
      'Origin: ' + TARGET_ORIGIN + '\r\n\r\n'
    );
  });

  /* the receiver applies zoom/start only to commands sent on the stream */
  function sendView() {
    if (!upstreamReady || closed) return;
    try {
      upstream.write(wsFrameMasked(Buffer.from(
        'GET /~~waterparam?zoom=' + view.zoom + '&start=' + view.start + '&slow=1'
      ), 1));
    } catch (e) { /* socket gone */ }
  }

  let handshakeDone = false;

  const onUpstreamData = (chunk) => {
    upBuf = Buffer.concat([upBuf, chunk]);

    if (!handshakeDone) {
      const idx = upBuf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      const head = upBuf.subarray(0, idx).toString();
      upBuf = upBuf.subarray(idx + 4);
      handshakeDone = true;
      if (!head.includes('101')) {
        try { socket.end(wsFrame(Buffer.from('upstream refused'), 8)); } catch (e) { /* ignore */ }
        socket.destroy();
        upstream.destroy();
        return;
      }
      upstreamReady = true;
      socket.write(wsFrame(Buffer.from('ready'), 1));
      sendView();
    }

    const [frames, rest] = wsParse(upBuf);
    upBuf = rest;

    for (const f of frames) {
      if (f.opcode !== 2) continue;
      const d = f.payload;

      if (d[0] === 0xff && d[1] !== 0xff) {
        /* control: type 1 carries the effective zoom and start */
        if (d[1] === 1 && d.length >= 8) {
          const msg = JSON.stringify({ zoom: d[2], start: d.readUInt32LE(3) });
          if (!closed) {
            try { socket.write(wsFrame(Buffer.from(msg), 1)); } catch (e) { closed = true; }
          }
        }
        continue;
      }

      const row = d[0] === 0xff && d[1] === 0xff ? d.subarray(1) : d;
      if (row.length < 8) continue;

      decodeRow(row, prev, adaptive);
      if (!closed) {
        try { socket.write(wsFrame(Buffer.from(prev), 2)); } catch (e) { closed = true; }
      }
    }
  };

  upstream.on('data', onUpstreamData);
  upstream.on('error', () => socket.destroy());
  upstream.on('close', () => socket.destroy());

  socket.on('data', (chunk) => {
    clientBuf = Buffer.concat([clientBuf, chunk]);
    if (clientBuf.length > 4096) clientBuf = clientBuf.subarray(clientBuf.length - 4096);

    const [frames, rest] = wsParseClient(clientBuf);
    clientBuf = rest;

    for (const f of frames) {
      if (f.opcode !== 1) continue;
      let msg;
      try { msg = JSON.parse(f.payload.toString()); } catch (e) { continue; }
      if (!msg || typeof msg !== 'object') continue;
      const z = Number(msg.zoom);
      const s = Number(msg.start);
      if (!Number.isFinite(z) || !Number.isFinite(s)) continue;
      view = {
        zoom: Math.max(0, Math.min(10, Math.floor(z))),
        start: Math.max(0, Math.floor(s)),
      };
      sendView();
    }
  });
  socket.on('close', () => { closed = true; upstream.destroy(); });
}

/* ---------- KiwiSDR IQ ---------- */

const KIWI_DEFAULT_HOST = process.env.KIWI_HOST || 'kiwisdr.serveftp.com';
const KIWI_DEFAULT_PORT = Number(process.env.KIWI_PORT || 8073);
const kiwiResolved = new Map();

/* follow the proxy redirects some Kiwis use before opening the websocket */
function resolveKiwi(host, port, cb) {
  const key = host + ':' + port;
  if (kiwiResolved.has(key)) {
    cb(kiwiResolved.get(key));
    return;
  }
  const ts = Math.floor(Date.now() / 1000);
  const req = http.get({ host, port, path: '/' + ts + '/SND', timeout: 6000 }, (res) => {
    res.resume();
    const loc = res.headers.location;
    if (res.statusCode >= 300 && res.statusCode < 400 && loc) {
      try {
        const u = new URL(loc);
        const hit = { host: u.hostname, port: Number(u.port || 80) };
        kiwiResolved.set(key, hit);
        cb(hit);
        return;
      } catch (e) { /* ignore */ }
    }
    const hit = { host, port };
    kiwiResolved.set(key, hit);
    cb(hit);
  });
  req.on('error', () => cb({ host, port }));
  req.on('timeout', () => { req.destroy(); cb({ host, port }); });
}

function handleKiwiUpgrade(req, socket) {
  socket.on('error', () => {});

  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }

  const accept = crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );

  const qs = new URLSearchParams(req.url.split('?')[1] || '');
  const host = String(qs.get('host') || KIWI_DEFAULT_HOST).slice(0, 200);
  const port = Math.max(1, Math.min(65535, Math.floor(Number(qs.get('port')) || KIWI_DEFAULT_PORT)));
  let freq = Math.max(0, Math.min(32000, Number(qs.get('freq')) || 10000));

  let up = null;
  let closed = false;
  let sampleRate = 0;
  let setupDone = false;
  let keepalive = null;
  let clientBuf = Buffer.alloc(0);

  const sendText = (s) => {
    if (closed) return;
    try { socket.write(wsFrame(Buffer.from(s), 1)); } catch (e) { closed = true; }
  };
  const sendMeta = () => sendText(JSON.stringify({ type: 'meta', sampleRate, freq, host, port }));

  const applySetup = () => {
    if (setupDone || !up) return;
    setupDone = true;
    try {
      up.send('SET AR OK in=' + Math.round(sampleRate || 12000) + ' out=44100');
      up.send('SET ident_user=sdr-decode');
      up.send('SET squelch=0 max=0');
      up.send('SET gen=0 mix=-1');
      up.send('SET genattn=0');
      up.send('SET agc=0 hang=0 thresh=-100 slope=6 decay=1000 manGain=50');
      up.send('SET mod=iq low_cut=-5000 high_cut=5000 freq=' + freq.toFixed(3));
    } catch (e) { /* ignore */ }
    sendMeta();
  };

  resolveKiwi(host, port, (target) => {
    if (closed) return;
    const ts = Math.floor(Date.now() / 1000);
    try {
      up = new WebSocket('ws://' + target.host + ':' + target.port + '/' + ts + '/SND');
    } catch (e) {
      sendText(JSON.stringify({ type: 'status', text: 'kiwi: ' + e.message }));
      socket.destroy();
      return;
    }
    up.binaryType = 'arraybuffer';

    up.onopen = () => {
      try { up.send('SET auth t=kiwi p='); } catch (e) { /* ignore */ }
      keepalive = setInterval(() => {
        try { up.send('SET keepalive'); } catch (e) { /* ignore */ }
      }, 5000);
    };

    up.onmessage = (ev) => {
      if (typeof ev.data === 'string') return;
      const p = Buffer.from(ev.data);
      const tag = p.subarray(0, 3).toString();

      if (tag === 'MSG') {
        const text = p.subarray(4).toString('latin1');
        const m = /sample_rate=([0-9.]+)/.exec(text);
        if (m) {
          sampleRate = parseFloat(m[1]);
          if (!setupDone) applySetup();
        }
        if (/^(too_busy|down|redirect|camp_disconnect)/.test(text) || /^badp=[1-9]/.test(text)) {
          sendText(JSON.stringify({ type: 'status', text: text }));
        }
        return;
      }
      if (tag !== 'SND') return;

      const flags = p[3];
      if (!(flags & 0x08)) return;            /* IQ needs the stereo stream */
      const little = (flags & 0x80) !== 0;
      const off = 20;                          /* 10 header + 10 GPS */
      const count = Math.floor((p.length - off) / 4);
      if (count <= 0) return;

      const out = Buffer.alloc(count * 4);
      for (let i = 0; i < count; i++) {
        const b = off + i * 4;
        let I;
        let Q;
        if (little) {
          I = p.readInt16LE(b);
          Q = p.readInt16LE(b + 2);
        } else {
          I = p.readInt16BE(b);
          Q = p.readInt16BE(b + 2);
        }
        out.writeInt16LE(I, i * 4);
        out.writeInt16LE(Q, i * 4 + 2);
      }
      if (!closed) {
        try { socket.write(wsFrame(out, 2)); } catch (e) { closed = true; }
      }
    };

    up.onclose = () => {
      if (keepalive) { clearInterval(keepalive); keepalive = null; }
      if (!closed) {
        sendText(JSON.stringify({ type: 'status', text: 'kiwi: соединение закрыто' }));
        try { socket.end(wsFrame(Buffer.from('kiwi closed'), 8)); } catch (e) { /* ignore */ }
        socket.destroy();
      }
    };
    up.onerror = () => { /* close handler reports */ };
  });

  socket.on('data', (chunk) => {
    clientBuf = Buffer.concat([clientBuf, chunk]);
    if (clientBuf.length > 4096) clientBuf = clientBuf.subarray(clientBuf.length - 4096);
    const [frames, rest] = wsParseClient(clientBuf);
    clientBuf = rest;
    for (const f of frames) {
      if (f.opcode !== 1) continue;
      let msg;
      try { msg = JSON.parse(f.payload.toString()); } catch (e) { continue; }
      if (!msg) continue;
      if (Number.isFinite(msg.freq)) {
        freq = Math.max(0, Math.min(32000, msg.freq));
        if (up && up.readyState === 1) {
          try { up.send('SET mod=iq low_cut=-5000 high_cut=5000 freq=' + freq.toFixed(3)); } catch (e) { /* ignore */ }
        }
        sendMeta();
      }
    }
  });

  socket.on('close', () => {
    closed = true;
    if (keepalive) { clearInterval(keepalive); keepalive = null; }
    if (up) { try { up.close(); } catch (e) { /* ignore */ } }
  });
}

/* KiwiSDR wideband waterfall (W/F): 1024 raw dBm bytes per row */

function handleKiwiWfUpgrade(req, socket) {
  socket.on('error', () => {});

  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }

  const accept = crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );

  const qs = new URLSearchParams(req.url.split('?')[1] || '');
  const host = String(qs.get('host') || KIWI_DEFAULT_HOST).slice(0, 200);
  const port = Math.max(1, Math.min(65535, Math.floor(Number(qs.get('port')) || KIWI_DEFAULT_PORT)));
  let zoom = Math.max(0, Math.min(14, Math.floor(Number(qs.get('zoom')) || 0)));
  let cf = Math.max(0, Math.min(32000, Number(qs.get('cf')) || 10000));
  let bandwidth = 30000;

  let up = null;
  let closed = false;
  let setupDone = false;
  let keepalive = null;
  let clientBuf = Buffer.alloc(0);

  const sendText = (s) => {
    if (closed) return;
    try { socket.write(wsFrame(Buffer.from(s), 1)); } catch (e) { closed = true; }
  };
  const sendMeta = () => sendText(JSON.stringify({ type: 'wf', zoom, cf, bandwidth }));

  const applySetup = () => {
    if (setupDone || !up) return;
    setupDone = true;
    try {
      up.send('SET ident_user=sdr-decode');
      up.send('SET wf_comp=0');
      up.send('SET wf_speed=4');
      up.send('SET maxdb=-10 mindb=-110');
      up.send('SET zoom=' + zoom + ' cf=' + cf.toFixed(6));
    } catch (e) { /* ignore */ }
    sendMeta();
  };

  resolveKiwi(host, port, (target) => {
    if (closed) return;
    const ts = Math.floor(Date.now() / 1000);
    try {
      up = new WebSocket('ws://' + target.host + ':' + target.port + '/' + ts + '/W/F');
    } catch (e) {
      sendText(JSON.stringify({ type: 'status', text: 'kiwi wf: ' + e.message }));
      socket.destroy();
      return;
    }
    up.binaryType = 'arraybuffer';

    up.onopen = () => {
      try { up.send('SET auth t=kiwi p='); } catch (e) { /* ignore */ }
      keepalive = setInterval(() => {
        try { up.send('SET keepalive'); } catch (e) { /* ignore */ }
      }, 5000);
    };

    up.onmessage = (ev) => {
      if (typeof ev.data === 'string') return;
      const p = Buffer.from(ev.data);
      const tag = p.subarray(0, 3).toString();

      if (tag === 'MSG') {
        const text = p.subarray(4).toString('latin1');
        const bw = /bandwidth=([0-9.]+)/.exec(text);
        if (bw) bandwidth = parseFloat(bw[1]) / 1000;
        const mx = /(?:^| )maxdb=(-?\d+)/.exec(text);
        const mn = /(?:^| )mindb=(-?\d+)/.exec(text);
        const cal = /(?:^| )wf_cal=(-?\d+)/.exec(text);
        if (mx || mn || cal) {
          sendText(JSON.stringify({
            type: 'levels',
            maxdb: mx ? Number(mx[1]) : undefined,
            mindb: mn ? Number(mn[1]) : undefined,
            cal: cal ? Number(cal[1]) : undefined,
          }));
        }
        if (/sample_rate=|wf_setup/.test(text)) applySetup();
        return;
      }
      if (tag !== 'W/F' || p.length < 16 + 32) return;

      /* header: id4, x_bin_server, flags(zoom low 16), seq — the server may
         clamp zoom (ZOOM_CAP) and start, so pass what it actually used */
      const xbin = p.readUInt32LE(4);
      const flags = p.readUInt32LE(8);
      const zoom = flags & 0xffff;
      const row = p.subarray(16, 16 + 1024);
      if (row.length !== 1024) return;

      const out = Buffer.alloc(8 + 1024);
      out.writeUInt32LE(xbin, 0);
      out.writeUInt16LE(zoom, 4);
      out.writeUInt16LE(flags >>> 16, 6);
      row.copy(out, 8);
      if (!closed) {
        try { socket.write(wsFrame(out, 2)); } catch (e) { closed = true; }
      }
    };

    up.onclose = () => {
      if (keepalive) { clearInterval(keepalive); keepalive = null; }
      if (!closed) {
        sendText(JSON.stringify({ type: 'status', text: 'kiwi wf: соединение закрыто' }));
        try { socket.end(wsFrame(Buffer.from('kiwi wf closed'), 8)); } catch (e) { /* ignore */ }
        socket.destroy();
      }
    };
    up.onerror = () => { /* close reports */ };
  });

  socket.on('data', (chunk) => {
    clientBuf = Buffer.concat([clientBuf, chunk]);
    if (clientBuf.length > 4096) clientBuf = clientBuf.subarray(clientBuf.length - 4096);
    const [frames, rest] = wsParseClient(clientBuf);
    clientBuf = rest;
    for (const f of frames) {
      if (f.opcode !== 1) continue;
      let msg;
      try { msg = JSON.parse(f.payload.toString()); } catch (e) { continue; }
      if (!msg) continue;
      if (Number.isFinite(msg.zoom)) zoom = Math.max(0, Math.min(14, Math.floor(msg.zoom)));
      if (Number.isFinite(msg.cf)) cf = Math.max(0, Math.min(32000, msg.cf));
      if (up && up.readyState === 1) {
        try { up.send('SET zoom=' + zoom + ' cf=' + cf.toFixed(6)); } catch (e) { /* ignore */ }
      }
      sendMeta();
    }
  });

  socket.on('close', () => {
    closed = true;
    if (keepalive) { clearInterval(keepalive); keepalive = null; }
    if (up) { try { up.close(); } catch (e) { /* ignore */ } }
  });
}

/* ---------- server ---------- */

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(req.url.split('?')[0]);
  } catch (e) {
    res.writeHead(400);
    res.end('bad request');
    return;
  }

  if (pathname === '/asr' && req.method === 'POST') {
    handleAsr(req, res);
    return;
  }
  if (pathname === '/health' && req.method === 'GET') {
    json(res, 200, { ok: true, service: 'sdr-decode-relay' });
    return;
  }
  if (STATIC.has(pathname)) {
    serveStatic(pathname, res);
    return;
  }
  if (pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  proxyHttp(req, res);
});

server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  else socket.destroy();
});

server.on('upgrade', (req, socket) => {
  if (req.url === '/wf' || req.url.startsWith('/wf?')) {
    handleWfUpgrade(req, socket);
    return;
  }
  if (req.url === '/kiwi' || req.url.startsWith('/kiwi?')) {
    handleKiwiUpgrade(req, socket);
    return;
  }
  if (req.url === '/kiwi/wf' || req.url.startsWith('/kiwi/wf?')) {
    handleKiwiWfUpgrade(req, socket);
    return;
  }

  socket.on('error', () => {});

  let buf = Buffer.alloc(0);
  let done = false;
  let upstream = null;

  const upstreamConnect = () => {
    upstream = net.connect(TARGET_PORT, TARGET_HOST, () => {
      const lines = [
        'GET ' + req.url + ' HTTP/1.1',
        'Host: ' + TARGET_HOST + ':' + TARGET_PORT,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: ' + req.headers['sec-websocket-key'],
        'Sec-WebSocket-Version: 13',
        'Origin: ' + TARGET_ORIGIN,
      ];
      upstream.write(lines.join('\r\n') + '\r\n\r\n');
    });
    upstream.on('data', onData);
    upstream.on('error', () => socket.destroy());
    upstream.on('close', () => socket.destroy());
  };

  const onData = (chunk) => {
    if (done) return;
    buf = Buffer.concat([buf, chunk]);
    if (buf.length > WS_HEADER_MAX) {
      socket.destroy();
      if (upstream) upstream.destroy();
      return;
    }
    const idx = buf.indexOf('\r\n\r\n');
    if (idx < 0) return;
    done = true;
    if (upstream) upstream.removeListener('data', onData);
    socket.write(buf.subarray(0, idx + 4));
    const rest = buf.subarray(idx + 4);
    if (rest.length) socket.write(rest);
    socket.pipe(upstream);
    upstream.pipe(socket);
  };

  socket.on('close', () => { if (upstream) upstream.destroy(); });
  upstreamConnect();
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('SDR decode relay → http://127.0.0.1:' + PORT + '/');
  console.log('receiver proxied through /sdr/, speech through POST /asr');
});
