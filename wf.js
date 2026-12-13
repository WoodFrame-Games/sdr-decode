'use strict';

/* Own waterfall: reads the receiver's waterstream through relay /wf and draws
   it on our canvas, so history survives page reloads of the receiver, zoom
   changes and their internal canvas clears. */

(function (root) {

  const WIDTH = 1024;

  let canvas = null;
  let g = null;
  let info = null;
  let ws = null;
  let running = false;
  let ready = false;
  let lastZoom = null;
  let lastStart = null;
  let rows = 0;
  let lut = null;

  /* their palette: black → blue → purple → magenta → pale yellow → white */
  function buildLut() {
    const out = new Uint32Array(256);
    for (let v = 0; v < 256; v++) {
      let r;
      let gg;
      let b;
      if (v < 64) {
        r = 0; gg = 0; b = 2 * v;
      } else if (v < 128) {
        r = 3 * v - 192; gg = 0; b = 2 * v;
      } else if (v < 192) {
        r = v + 64;
        gg = Math.round(256 * Math.sqrt((v - 128) / 64));
        b = 511 - 2 * v;
      } else {
        r = 255; gg = 255; b = 2 * v - 256;
      }
      const rr = Math.max(0, Math.min(255, Math.round(r)));
      const g2 = Math.max(0, Math.min(255, gg));
      const bb = Math.max(0, Math.min(255, Math.round(b)));
      out[v] = (255 << 24) | (bb << 16) | (g2 << 8) | rr;
    }
    return out;
  }

  function paintRow(row) {
    if (!g) return;
    g.drawImage(canvas, 0, 0, WIDTH, canvas.height - 1, 0, 1, WIDTH, canvas.height - 1);

    const img = g.createImageData(WIDTH, 1);
    const px = new Uint32Array(img.data.buffer);
    for (let i = 0; i < WIDTH; i++) px[i] = lut[row[i] & 0xff];
    g.putImageData(img, 0, 0);
    rows++;
  }

  function stop() {
    running = false;
    ready = false;
    if (ws) {
      try { ws.close(); } catch (e) { /* ignore */ }
      ws = null;
    }
    if (info) info.textContent = 'водопад: остановлен';
  }

  function connect(zoom, start) {
    if (!running) return;
    if (ws) {
      try { ws.close(); } catch (e) { /* ignore */ }
      ws = null;
    }

    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    const url = proto + location.host + '/wf?zoom=' + zoom + '&start=' + start;
    const sock = new WebSocket(url);
    sock.binaryType = 'arraybuffer';
    ws = sock;

    sock.onopen = () => {
      if (info) info.textContent = 'водопад: подключён, ждём строки';
    };

    sock.onmessage = (e) => {
      if (typeof e.data === 'string') {
        if (e.data === 'ready') {
          ready = true;
          if (info) info.textContent = 'водопад: поток пошёл';
        }
        return;
      }
      const row = new Uint8Array(e.data);
      if (row.length === WIDTH) paintRow(row);
    };

    sock.onclose = () => {
      ready = false;
      if (!running) return;
      if (info) info.textContent = 'водопад: переподключение…';
      setTimeout(() => {
        if (running) connect(lastZoom == null ? zoom : lastZoom, lastStart == null ? start : lastStart);
      }, 1500);
    };

    sock.onerror = () => { /* close handler retries */ };
  }

  function frame() {
    return root.document.getElementById('sdr');
  }

  function receiverState() {
    try {
      const f = frame();
      const w = f && f.contentWindow;
      const e = w && w.bi && w.bi[w.band];
      if (!e) return null;
      return {
        zoom: e.zoom,
        start: e.start,
        center: e.effcenterfreq,
        span: e.effsamplerate,
        maxzoom: e.maxzoom,
        base: e.samplerate,
      };
    } catch (err) {
      return null;
    }
  }

  function describe(st) {
    if (!st) return 'водопад: нет данных о полосе';
    const lo = (st.center - st.span / 2).toFixed(1);
    const hi = (st.center + st.span / 2).toFixed(1);
    return 'водопад · ' + lo + '–' + hi + ' кГц · строк ' + rows;
  }

  function tick() {
    if (!running) return;
    const st = receiverState();

    if (st && (st.zoom !== lastZoom || st.start !== lastStart)) {
      lastZoom = st.zoom;
      lastStart = st.start;
      connect(st.zoom, st.start);
    }

    if (info) info.textContent = describe(st);
    setTimeout(tick, 1000);
  }

  function start() {
    if (running) return;
    canvas = root.document.getElementById('wfCanvas');
    info = root.document.getElementById('wfInfo');
    if (!canvas) return;

    g = canvas.getContext('2d');
    lut = buildLut();
    g.fillStyle = '#0b0805';
    g.fillRect(0, 0, canvas.width, canvas.height);

    running = true;
    rows = 0;
    lastZoom = null;
    lastStart = null;

    const st = receiverState();
    if (st) {
      lastZoom = st.zoom;
      lastStart = st.start;
      connect(st.zoom, st.start);
    } else {
      connect(0, 0);
    }
    tick();
  }

  function clear() {
    if (!g || !canvas) return;
    g.fillStyle = '#0b0805';
    g.fillRect(0, 0, canvas.width, canvas.height);
    rows = 0;
  }

  function tuneAt(clientX) {
    const st = receiverState();
    if (!st || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const freq = st.center - st.span / 2 + frac * st.span;
    try {
      frame().contentWindow.postMessage('tune ' + freq.toFixed(2), '*');
    } catch (e) { /* no receiver */ }
  }

  root.addEventListener('DOMContentLoaded', () => {
    const c = root.document.getElementById('wfCanvas');
    const btn = root.document.getElementById('wfClear');
    if (c) c.addEventListener('click', (e) => tuneAt(e.clientX));
    if (btn) btn.addEventListener('click', clear);
  });

  root.WF = { start, stop, clear, get ready() { return ready; } };

})(typeof window !== 'undefined' ? window : globalThis);
