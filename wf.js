'use strict';

/* Own waterfall, scale, pan/zoom and receiver controls.
   Rows come from relay /wf, which decodes the receiver's compressed stream.
   The view (zoom + start) is kept here, not in the receiver's canvas, so it
   works with the receiver iframe hidden and survives their canvas clears. */

(function (root) {

  const WIDTH = 1024;
  const H = 200;
  const AXIS = 44;
  const STRIP = 18;          /* marker strip height, like the receiver's scale */

  const BANDS = [
    { label: '49m', min: 5900, max: 6200 },
    { label: '41m', min: 7200, max: 7450 },
    { label: '31m', min: 9400, max: 9900 },
    { label: '25m', min: 11600, max: 12100 },
    { label: '22m', min: 13570, max: 13870 },
    { label: '19m', min: 15100, max: 15800 },
    { label: '16m', min: 17480, max: 17900 },
    { label: '13m', min: 21450, max: 21850 },
  ];

  const MODES = ['AM', 'FM', 'USB', 'LSB', 'CW'];

  let canvas = null;
  let axis = null;
  let g = null;
  let ga = null;
  let info = null;
  let freqEl = null;
  let bandRow = null;
  let modeRow = null;

  let ws = null;
  let running = false;
  let ready = false;
  let rows = 0;
  let lut = null;
  let drag = null;
  let mode = 'USB';

  /* rows kept in power values plus the window they were captured in, so a
     zoom or pan can be re-drawn over the existing history at once */
  const history = [];

  /* our view of the band, in the receiver's own units:
     view = confirmed by the receiver (used to map rows to frequencies)
     want = requested (labels, gestures) */
  let view = { zoom: 0, start: 0 };
  let want = { zoom: 0, start: 0 };
  let lastBand = null;
  let sendTimer = null;

  /* receiver's own marker images, so the scale looks the same */
  let imgCarrier = null;
  let imgLower = null;
  let imgUpper = null;

  function frame() {
    return root.document.getElementById('sdr');
  }

  function receiver() {
    try {
      const f = frame();
      return f && f.contentWindow;
    } catch (e) {
      return null;
    }
  }

  function bandInfo() {
    try {
      const w = receiver();
      const e = w && w.bi && w.bi[w.band];
      if (!e) return null;
      return {
        band: w.band,
        centerfreq: e.centerfreq,
        samplerate: e.samplerate,
        maxzoom: e.maxzoom,
        zoom: e.zoom,
        start: e.start,
        mode: w.mode,
        lo: w.lo,
        hi: w.hi,
        raw: w.freq,
        freq: typeof w.nominalfreq === 'function' ? w.nominalfreq() : w.freq,
      };
    } catch (e) {
      return null;
    }
  }

  /* frequency window described by a zoom/start pair */
  function windowFor(b, zoom, start) {
    const span = b.samplerate / Math.pow(2, zoom);
    const unit = b.samplerate / Math.pow(2, b.maxzoom) / WIDTH;
    const center = b.centerfreq - b.samplerate / 2 + start * unit + span / 2;
    return { center, span };
  }

  /* start value that puts the given frequency at the window centre */
  function startFor(b, zoom, freq) {
    const span = b.samplerate / Math.pow(2, zoom);
    const unit = b.samplerate / Math.pow(2, b.maxzoom) / WIDTH;
    const align = Math.pow(2, b.maxzoom - zoom);
    let start = (freq - b.centerfreq + b.samplerate / 2 - span / 2) / unit;
    start = Math.round(start / align) * align;

    const maxStart = (WIDTH << b.maxzoom) - (WIDTH << (b.maxzoom - zoom));
    if (!isFinite(start)) return 0;
    return Math.max(0, Math.min(maxStart, start));
  }

  function state() {
    return viewState(want);
  }

  /* geometry of a requested view: labels, gestures and redraw target */
  function viewState(v) {
    const b = bandInfo();
    if (!b) return null;
    const zoom = Math.max(0, Math.min(b.maxzoom, v.zoom));
    const win = windowFor(b, zoom, v.start);
    return {
      band: b.band,
      zoom,
      start: v.start,
      maxzoom: b.maxzoom,
      samplerate: b.samplerate,
      center: win.center,
      span: win.span,
      freq: b.freq,
      raw: b.raw,
      mode: b.mode,
      lo: b.lo,
      hi: b.hi,
      base: b,
    };
  }

  /* their palette: black → blue → purple → magenta → pale yellow → white */
  function buildLut() {
    const out = new Uint32Array(256);
    for (let v = 0; v < 256; v++) {
      let r;
      let gg;
      let b;
      if (v < 64) { r = 0; gg = 0; b = 2 * v; }
      else if (v < 128) { r = 3 * v - 192; gg = 0; b = 2 * v; }
      else if (v < 192) { r = v + 64; gg = Math.round(256 * Math.sqrt((v - 128) / 64)); b = 511 - 2 * v; }
      else { r = 255; gg = 255; b = 2 * v - 256; }
      const rr = Math.max(0, Math.min(255, Math.round(r)));
      const g2 = Math.max(0, Math.min(255, gg));
      const bb = Math.max(0, Math.min(255, Math.round(b)));
      out[v] = (255 << 24) | (bb << 16) | (g2 << 8) | rr;
    }
    return out;
  }

  function paintRow(row) {
    if (!g) return;
    const st = viewState(view);
    if (st) {
      history.push({ b: Uint8Array.from(row), lo: st.center - st.span / 2, span: st.span });
      if (history.length > H) history.shift();
    }

    /* newest row at the bottom edge: history moves up */
    g.drawImage(canvas, 0, 1, WIDTH, H - 1, 0, 0, WIDTH, H - 1);
    const img = g.createImageData(WIDTH, 1);
    const px = new Uint32Array(img.data.buffer);
    for (let i = 0; i < WIDTH; i++) px[i] = lut[row[i] & 0xff];
    g.putImageData(img, 0, H - 1);
    rows++;
  }

  /* repaint the kept rows into the current frequency window */
  function redrawHistory(st) {
    if (!g) return;
    const img = g.createImageData(WIDTH, H);
    const px = new Uint32Array(img.data.buffer);

    if (st && st.span) {
      const newLo = st.center - st.span / 2;
      const rowsKept = history.slice(-H);
      const top = H - rowsKept.length;
      for (let r = 0; r < rowsKept.length; r++) {
        const h = rowsKept[r];
        const dst = (top + r) * WIDTH;
        const k = WIDTH / h.span;
        for (let x = 0; x < WIDTH; x++) {
          const f = newLo + ((x + 0.5) / WIDTH) * st.span;
          const sx = Math.round((f - h.lo) * k - 0.5);
          px[dst + x] = sx >= 0 && sx < WIDTH ? lut[h.b[sx]] : 0xff000000;
        }
      }
    }

    g.putImageData(img, 0, 0);
  }

  let lastRedraw = 0;
  let redrawTimer = null;

  function scheduleRedraw() {
    const wait = 45 - (Date.now() - lastRedraw);
    if (wait <= 0) {
      lastRedraw = Date.now();
      redrawHistory(state());
      return;
    }
    if (redrawTimer) return;
    redrawTimer = setTimeout(() => {
      redrawTimer = null;
      lastRedraw = Date.now();
      redrawHistory(state());
    }, wait);
  }

  function fmt(f) {
    return f >= 1000 ? (f / 1000).toFixed(3) + ' МГц' : f.toFixed(1) + ' кГц';
  }

  function drawAxis(st) {
    if (!ga) return;
    ga.setTransform(1, 0, 0, 1, 0, 0);
    ga.clearRect(0, 0, WIDTH, AXIS);
    ga.fillStyle = '#0b0805';
    ga.fillRect(0, 0, WIDTH, AXIS);
    ga.font = '10px "Courier New", monospace';
    ga.textBaseline = 'middle';
    ga.textAlign = 'center';

    if (!st || !st.span) return;

    const lo = st.center - st.span / 2;
    const hi = st.center + st.span / 2;
    const rawSpan = (hi - lo) / 8;
    const pow = Math.pow(10, Math.floor(Math.log10(rawSpan)));
    const norm = rawSpan / pow;
    const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * pow;
    const first = Math.ceil(lo / step) * step;

    ga.strokeStyle = 'rgba(203, 181, 140, .35)';
    ga.fillStyle = 'rgba(203, 181, 140, .85)';

    for (let f = first; f <= hi; f += step) {
      const x = ((f - lo) / (hi - lo)) * WIDTH;
      ga.beginPath();
      ga.moveTo(x, STRIP);
      ga.lineTo(x, STRIP + 6);
      ga.stroke();
      const label = st.span > 2000 ? (f / 1000).toFixed(1) : f.toFixed(0);
      ga.fillText(label, Math.max(18, Math.min(WIDTH - 18, x)), AXIS - 9);
    }

    /* markers live in the strip just under the waterfall, like the receiver's
       own scale: yellow passband line, yellow carrier line, edge arrows */
    const xOf = (f) => ((f - lo) / st.span) * WIDTH;
    const xl = xOf(st.raw + st.lo);
    const xh = xOf(st.raw + st.hi);
    const left = Math.min(xl, xh);
    const right = Math.max(xl, xh);

    if (right >= 0 && left <= WIDTH && right - left >= 0.5) {
      ga.fillStyle = '#ffff00';
      ga.fillRect(left, 2, Math.max(1, right - left), 1);
      if (imgLower) ga.drawImage(imgLower, Math.round(left) - imgLower.width, 0);
      else grip(ga, left, -1);
      if (imgUpper) ga.drawImage(imgUpper, Math.round(right), 0);
      else grip(ga, right, 1);
    }

    const xa = Math.round(xOf(st.raw));
    if (xa >= -3 && xa <= WIDTH + 3) {
      if (imgCarrier) {
        ga.drawImage(imgCarrier, xa, 0);
      } else {
        ga.fillStyle = '#ffff00';
        ga.fillRect(xa, 0, 1, STRIP);
      }
    }
  }

  /* small arrow-shaped grab handle on a passband edge */
  function grip(ctx, x, dir) {
    const y = 10;
    ctx.fillStyle = 'rgba(248, 252, 0, .95)';
    ctx.beginPath();
    ctx.moveTo(x, y - 7);
    ctx.lineTo(x, y + 7);
    ctx.lineTo(x + dir * 8, y);
    ctx.closePath();
    ctx.fill();
  }

  function updateReadout(st) {
    if (!st) return;
    if (freqEl) freqEl.textContent = fmt(st.freq);
    if (info) {
      info.textContent = fmt(st.center - st.span / 2) + ' – ' + fmt(st.center + st.span / 2) +
        ' · ×' + Math.round(Math.pow(2, st.zoom)) + ' · строк ' + rows;
    }
    [...bandRow.children].forEach((b) => {
      const inBand = st.freq >= Number(b.dataset.min) && st.freq <= Number(b.dataset.max);
      b.classList.toggle('active', inBand);
    });
    [...modeRow.children].forEach((b) =>
      b.classList.toggle('active', b.dataset.mode.toLowerCase() === String(st.mode || mode).toLowerCase()));
  }

  /* ---------- receiver actions ---------- */

  function tune(freq) {
    try {
      const w = receiver();
      const e = w && w.bi && w.bi[w.band];
      if (!w) return;
      if (e && (freq < e.centerfreq - e.samplerate / 2 || freq > e.centerfreq + e.samplerate / 2)) {
        w.setfreqb(freq);
        return;
      }
      w.setfreq(freq);
    } catch (err) { /* no receiver */ }
  }

  /* filter edges are offsets from the carrier, in kHz */
  function setFilter(lo, hi) {
    try {
      const w = receiver();
      if (!w) return;
      const width = hi - lo;
      if (width < 0.02 || width > 40) return;
      if (typeof w.updbw === 'function') {
        w.lo = lo;
        w.hi = hi;
        w.updbw();
      } else {
        w.setmf(w.mode, lo, hi);
      }
    } catch (err) { /* no receiver */ }
  }

  function setMode(m) {
    try { receiver().set_mode(m); } catch (e) { /* no receiver */ }
    mode = m;
  }

  /* ---------- view ---------- */

  function setView(zoom, start) {
    if (!running) return;
    if (zoom === want.zoom && start === want.start) return;
    want = { zoom, start };
    if (sendTimer) clearTimeout(sendTimer);
    sendTimer = setTimeout(() => {
      sendTimer = null;
      sendView();
    }, 60);
    scheduleRedraw();
  }

  function zoomFull() {
    const b = bandInfo();
    setView(0, 0);
    if (b) syncReadout();
  }

  function showBand(band) {
    const st = state();
    if (!st) return;
    const width = band.max - band.min;
    let zoom = 0;
    while (zoom < st.maxzoom && st.samplerate / Math.pow(2, zoom) > width * 1.6) zoom++;
    const center = (band.min + band.max) / 2;
    setView(zoom, startFor(st.base, zoom, center));
    tune(center);
  }

  function syncReadout() {
    const st = state();
    drawAxis(st);
    updateReadout(st);
  }

  /* ---------- stream ---------- */

  function connect() {
    if (!running) return;
    if (ws) {
      try { ws.close(); } catch (e) { /* ignore */ }
      ws = null;
    }

    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    const sock = new WebSocket(proto + location.host + '/wf?zoom=' + view.zoom + '&start=' + view.start);
    sock.binaryType = 'arraybuffer';
    ws = sock;

    sock.onmessage = (e) => {
      if (typeof e.data === 'string') {
        if (e.data === 'ready') {
          ready = true;
          sendView();
          return;
        }
        try {
          const msg = JSON.parse(e.data);
          if (msg && Number.isFinite(msg.zoom) && Number.isFinite(msg.start)) {
            /* the receiver quantises start; follow what it really shows */
            view = { zoom: msg.zoom, start: msg.start };
            if (msg.zoom === want.zoom) want = { zoom: msg.zoom, start: msg.start };
            scheduleRedraw();
            syncReadout();
          }
        } catch (err) { /* not ours */ }
        return;
      }
      const row = new Uint8Array(e.data);
      if (row.length === WIDTH) paintRow(row);
    };

    sock.onclose = () => {
      ready = false;
      if (!running) return;
      setTimeout(() => { if (running) connect(); }, 1500);
    };
  }

  function sendView() {
    if (!ws || ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify({ zoom: want.zoom, start: want.start }));
    } catch (e) { /* socket closing */ }
  }

  function sync() {
    if (!running) return;
    const b = bandInfo();

    /* station switched band: adopt its own zoom/start once */
    if (b && b.band !== lastBand) {
      lastBand = b.band;
      mode = b.mode;
      if (b.zoom !== view.zoom || b.start !== view.start) {
        view = { zoom: b.zoom, start: b.start };
        want = { zoom: b.zoom, start: b.start };
        sendView();
        scheduleRedraw();
      }
    }

    syncReadout();
    setTimeout(sync, 700);
  }

  /* ---------- input ---------- */

  function axisX(clientX) {
    if (!axis) return 0;
    const r = axis.getBoundingClientRect();
    return ((clientX - r.left) / r.width) * WIDTH;
  }

  function xOfFreq(freq, st) {
    return ((freq - (st.center - st.span / 2)) / st.span) * WIDTH;
  }

  function freqAtX(clientX, el) {
    const st = state();
    if (!st || !el) return null;
    const r = el.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    return st.center - st.span / 2 + frac * st.span;
  }

  /* which part of the scale strip is under the pointer */
  function axisHit(clientX) {
    const st = state();
    if (!st || !axis) return 'tune';
    const x = axisX(clientX);
    const xa = xOfFreq(st.raw, st);
    const xl = xOfFreq(st.raw + st.lo, st);
    const xh = xOfFreq(st.raw + st.hi, st);
    const left = Math.min(xl, xh);
    const right = Math.max(xl, xh);
    if (right - left >= 12) {
      if (Math.abs(x - left) <= 7) return 'lo';
      if (Math.abs(x - right) <= 7) return 'hi';
      if (x > left && x < right) return 'bar';
    }
    if (Math.abs(x - xa) <= 8) return 'bar';
    return 'tune';
  }

  /* ---------- waterfall: drag pans the view, click tunes ---------- */

  function onPointerDown(e) {
    if (!canvas) return;
    try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointer */ }
    const st = state();
    drag = {
      x: e.clientX,
      moved: false,
      center: st ? st.center : null,
      zoom: st ? st.zoom : 0,
      span: st ? st.span : 0,
      base: st ? st.base : null,
      width: canvas.getBoundingClientRect().width || 1,
    };
    e.preventDefault();
  }

  function onPointerMove(e) {
    if (!drag || !canvas) return;
    const dx = e.clientX - drag.x;
    if (!drag.moved && Math.abs(dx) < 3) return;
    if (!drag.moved) {
      drag.moved = true;
      const st = state();
      if (st) {
        drag.center = st.center;
        drag.zoom = st.zoom;
        drag.span = st.span;
        drag.base = st.base;
      }
    }
    if (!drag.base || !drag.span) return;
    const perPixel = drag.span / drag.width;
    setView(drag.zoom, startFor(drag.base, drag.zoom, drag.center - dx * perPixel));
    syncReadout();
  }

  function onPointerUp(e) {
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    if (!moved) {
      const freq = freqAtX(e.clientX, canvas);
      if (freq != null) { tune(freq); syncReadout(); }
    }
  }

  function onHover() {
    if (drag || !canvas) return;
    canvas.style.cursor = 'grab';
  }

  function onWheel(e) {
    if (!canvas) return;
    e.preventDefault();
    const st = state();
    const anchor = freqAtX(e.clientX, canvas);
    if (!st || anchor == null) return;
    const z = Math.max(0, Math.min(st.maxzoom, st.zoom + (e.deltaY < 0 ? 1 : -1)));
    if (z === st.zoom) return;
    setView(z, startFor(st.base, z, anchor));
    syncReadout();
  }

  /* ---------- scale strip: click/drag tunes, arrows stretch the filter ---------- */

  let axisDrag = null;

  function onAxisDown(e) {
    const st = state();
    if (!st || !axis) return;
    try { axis.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointer */ }
    const r = axis.getBoundingClientRect();
    axisDrag = {
      hit: axisHit(e.clientX),
      startX: e.clientX,
      span: st.span,
      raw0: st.raw,
      lo0: st.lo,
      hi0: st.hi,
      width: r.width || 1,
    };
    if (axisDrag.hit === 'tune') tune(freqAtX(e.clientX, axis));
    syncReadout();
    e.preventDefault();
  }

  function onAxisMove(e) {
    if (!axisDrag) return;
    const pp = axisDrag.span / axisDrag.width;
    const dx = e.clientX - axisDrag.startX;
    if (axisDrag.hit === 'tune') tune(freqAtX(e.clientX, axis));
    else if (axisDrag.hit === 'bar') tune(axisDrag.raw0 + dx * pp);
    else if (axisDrag.hit === 'lo') setFilter(axisDrag.lo0 + dx * pp, axisDrag.hi0);
    else setFilter(axisDrag.lo0, axisDrag.hi0 + dx * pp);
    syncReadout();
  }

  function onAxisHover(e) {
    if (!axisDrag) return;
    const hit = axisHit(e.clientX);
    axis.style.cursor = hit === 'lo' || hit === 'hi' ? 'ew-resize'
      : hit === 'bar' ? 'move' : 'crosshair';
  }

  function onAxisWheel(e) {
    if (!axis) return;
    e.preventDefault();
    const st = state();
    if (!st) return;
    const step = (st.span / 64) * (e.deltaY < 0 ? 1 : -1);
    tune(st.raw + step);
    syncReadout();
  }

  function zoomBy(dir) {
    const st = state();
    if (!st) return;
    const z = Math.max(0, Math.min(st.maxzoom, st.zoom + dir));
    if (z === st.zoom) return;
    const lo = st.center - st.span / 2;
    const hi = st.center + st.span / 2;
    const anchor = st.freq > lo && st.freq < hi ? st.freq : st.center;
    setView(z, startFor(st.base, z, anchor));
    syncReadout();
  }

  function panBy(dir) {
    const st = state();
    if (!st) return;
    setView(st.zoom, startFor(st.base, st.zoom, st.center + dir * st.span * 0.5));
    syncReadout();
  }

  /* ---------- setup ---------- */

  function start() {
    if (running) return;
    canvas = root.document.getElementById('wfCanvas');
    axis = root.document.getElementById('wfAxis');
    info = root.document.getElementById('wfInfo');
    freqEl = root.document.getElementById('wfFreq');
    bandRow = root.document.getElementById('wfBands');
    modeRow = root.document.getElementById('wfModes');
    if (!canvas || !axis) return;

    g = canvas.getContext('2d');
    ga = axis.getContext('2d');
    lut = buildLut();

    /* the receiver's own marker pictures */
    const loadImg = (src, set) => {
      const img = new Image();
      img.onload = () => { set(img); syncReadout(); };
      img.src = src;
    };
    loadImg('/sdr/carrier.png', (i) => { imgCarrier = i; });
    loadImg('/sdr/edgelower.png', (i) => { imgLower = i; });
    loadImg('/sdr/edgeupper.png', (i) => { imgUpper = i; });

    g.fillStyle = '#0b0805';
    g.fillRect(0, 0, WIDTH, H);
    ga.fillStyle = '#0b0805';
    ga.fillRect(0, 0, WIDTH, AXIS);

    if (!bandRow.children.length) {
      for (const b of BANDS) {
        const el = root.document.createElement('button');
        el.type = 'button';
        el.textContent = b.label;
        el.dataset.min = String(b.min);
        el.dataset.max = String(b.max);
        el.addEventListener('click', () => showBand(b));
        bandRow.appendChild(el);
      }
    }
    if (!modeRow.children.length) {
      for (const m of MODES) {
        const el = root.document.createElement('button');
        el.type = 'button';
        el.textContent = m;
        el.dataset.mode = m;
        el.addEventListener('click', () => setMode(m));
        modeRow.appendChild(el);
      }
    }

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', (e) => {
      if (drag) onPointerMove(e);
      else onHover(e);
    });
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', () => { drag = null; });
    canvas.addEventListener('wheel', onWheel, { passive: false });

    axis.addEventListener('pointerdown', onAxisDown);
    axis.addEventListener('pointermove', onAxisMove);
    axis.addEventListener('pointerup', () => { axisDrag = null; });
    axis.addEventListener('pointercancel', () => { axisDrag = null; });
    axis.addEventListener('pointermove', (e) => { if (!axisDrag) onAxisHover(e); });
    axis.addEventListener('wheel', onAxisWheel, { passive: false });

    const fullBtn = root.document.getElementById('wfFull');
    const clearBtn = root.document.getElementById('wfClear');
    const zIn = root.document.getElementById('wfZoomIn');
    const zOut = root.document.getElementById('wfZoomOut');
    const leftBtn = root.document.getElementById('wfLeft');
    const rightBtn = root.document.getElementById('wfRight');
    if (fullBtn) fullBtn.addEventListener('click', zoomFull);
    if (clearBtn) clearBtn.addEventListener('click', clear);
    if (zIn) zIn.addEventListener('click', () => zoomBy(1));
    if (zOut) zOut.addEventListener('click', () => zoomBy(-1));
    if (leftBtn) leftBtn.addEventListener('click', () => panBy(-1));
    if (rightBtn) rightBtn.addEventListener('click', () => panBy(1));

    running = true;
    rows = 0;
    lastBand = null;

    const b = bandInfo();
    view = b ? { zoom: b.zoom, start: b.start } : { zoom: 0, start: 0 };
    want = { zoom: view.zoom, start: view.start };
    if (b) mode = b.mode;
    lastBand = b ? b.band : null;
    connect();
    sync();
  }

  function stop() {
    running = false;
    ready = false;
    if (sendTimer) {
      clearTimeout(sendTimer);
      sendTimer = null;
    }
    if (ws) {
      try { ws.close(); } catch (e) { /* ignore */ }
      ws = null;
    }
  }

  function clear() {
    if (!g) return;
    history.length = 0;
    g.fillStyle = '#0b0805';
    g.fillRect(0, 0, WIDTH, H);
    rows = 0;
  }

  root.WF = { start, stop, clear, zoomFull, get ready() { return ready; }, setMode, showBand,
    get view() { return { zoom: want.zoom, start: want.start, rows, ws: !!ws }; } };

})(typeof window !== 'undefined' ? window : globalThis);
