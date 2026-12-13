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
        'GET /~~waterparam?zoom=' + view.zoom + '&start=' + view.start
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
