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
