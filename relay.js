'use strict';

/* S-1 relay
   Serves the radio interface and reverse-proxies the WebSDR receiver
   (HTTP + WebSocket) so its page is same-origin with our UI.
   Usage: node relay.js [port]   (default 8791) */

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const PORT = Number(process.argv[2] || process.env.PORT || 8791);
const TARGET_HOST = 'websdr.ewi.utwente.nl';
const TARGET_PORT = 8901;
const TARGET_ORIGIN = 'http://' + TARGET_HOST + ':' + TARGET_PORT;
const ROOT = __dirname;

const WHISPER_BIN = process.env.WHISPER_BIN || 'C:\\Work\\whisper.cpp\\build-vulkan\\bin\\whisper-cli.exe';
const WHISPER_MODEL = process.env.WHISPER_MODEL || 'C:\\Work\\gguf\\whisper\\ggml-large-v3-turbo.bin';

const STATIC = new Set(['/', '/index.html', '/app.js', '/style.css', '/cw.js', '/rtty.js', '/tap.js']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

function serveStatic(pathname, res) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT) || !fs.existsSync(file)) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(file).pipe(res);
}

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
    } else {
      res.writeHead(pres.statusCode, h);
      pres.pipe(res);
    }
  });

  preq.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502);
      res.end('relay: upstream error');
    }
  });
  req.pipe(preq);
}

function handleAsr(req, res) {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const buf = Buffer.concat(chunks);
    if (!buf.length) {
      res.writeHead(400);
      res.end('empty body');
      return;
    }
    const tmp = path.join(os.tmpdir(), 'asr-' + process.pid + '-' + Date.now() + '.wav');
    fs.writeFileSync(tmp, buf);

    const t0 = Date.now();
    const child = spawn(WHISPER_BIN, ['-m', WHISPER_MODEL, '-l', 'auto', '-f', tmp, '-nt']);
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch (e) { /* ignore */ } }, 300000);

    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      fs.unlink(tmp, () => {});
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      fs.unlink(tmp, () => {});
      const lm = /auto-detected language:\s*([a-z]{2,3})\s*\(p\s*=\s*([0-9.]+)\)/i.exec(err);
      const text = out.split('\n').map((s) => s.trim()).filter(Boolean).join(' ');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: code === 0,
        language: lm ? lm[1] : null,
        langProb: lm ? Number(lm[2]) : null,
        text,
        ms: Date.now() - t0,
      }));
    });
  });
}

const server = http.createServer((req, res) => {
  const pathname = req.url.split('?')[0];
  if (pathname === '/asr' && req.method === 'POST') {
    handleAsr(req, res);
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

server.on('upgrade', (req, socket) => {
  socket.on('error', () => {});
  const upstream = net.connect(TARGET_PORT, TARGET_HOST, () => {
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

  let buf = Buffer.alloc(0);
  let done = false;

  const onData = (chunk) => {
    if (done) return;
    buf = Buffer.concat([buf, chunk]);
    const idx = buf.indexOf('\r\n\r\n');
    if (idx < 0) return;
    done = true;
    upstream.removeListener('data', onData);
    socket.write(buf.subarray(0, idx + 4));
    const rest = buf.subarray(idx + 4);
    if (rest.length) socket.write(rest);
    socket.pipe(upstream);
    upstream.pipe(socket);
  };

  upstream.on('data', onData);
  upstream.on('error', () => socket.destroy());
  upstream.on('close', () => socket.destroy());
  socket.on('close', () => upstream.destroy());
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('S-1 relay → http://127.0.0.1:' + PORT + '/');
  console.log('WebSDR proxied through /sdr/');
});
