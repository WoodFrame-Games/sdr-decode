'use strict';

/* Own waterfall, scale, pan/zoom and receiver controls.

   Data: two streams from relay /wf run at the same time.
   - background: whole band, zoom 0, never retuned, so nothing outside the
     current window is ever lost;
   - foreground: the window currently being viewed, with full server-side
     resolution.
   Every stream row is stored with the frequency window it belongs to, so the
   canvas can be re-composed for any view from everything captured so far.

   Rendering: rows are composed per pixel (foreground wins where it has data,
   background fills the rest) and upscaled with linear interpolation. */

(function (root) {

  const DATA = 1024;         /* bins per row from the receiver */
  const RW = 3072;           /* canvas width: 2 render pixels per bin */
  const H = 200;
  const AXIS = 44;
  const AXIS_W = 1024;
  const MARK_Y = 15;         /* marker strip top, as in the receiver's scale */
  const MARK_H = 18;
  const DT = 40;             /* ms per waterfall row */
  const FG_FRESH = 400;      /* how old a foreground row may be for "now" */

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

  let lut = null;
  let mode = 'USB';

  /* view = confirmed by the receiver (row mapping for the foreground stream)
     want = requested (labels, gestures, redraw target) */
  let view = { zoom: 0, start: 0 };
  let want = { zoom: 0, start: 0 };
  let fgView = { zoom: 0, start: 0 };
  let lastBand = null;

  let bgSock = null;
  let fgSock = null;
  let kiwiSock = null;
  let sourceType = 'websdr';
  let kiwiHost = 'kiwisdr.birdsnest.name';
  let kiwiPort = 8073;
  let kiwiMeta = { zoom: 0, cf: 10000, bandwidth: 30000 };
  let kiwiZoom = 3;            /* 8 strips of 3.75 MHz */
  let kiwiTarget = 0;
  let kiwiCycle = null;
  let kiwiMode = 'strips';     /* 'view' = refine the current window, 'strips' = mosaic */
  let kiwiViewTicks = 0;
  let kiwiViewWindow = null;
  let kiwiReqZoom = 0;
  let kiwiDmin = -110;
  let kiwiDmax = -10;
  let kiwiCal = 0;
  let kiwiLevels = false;
  const kiwiDebug = { state: 'none', rows: 0, meta: 0, err: null, lastZoom: null, lastSpan: null, lastLo: null, mindb: null, maxdb: null, cal: null, levels: false };
  let kiwiTries = 0;
  let running = false;
  let ready = false;
  let rows = 0;

  const bgRows = [];
  const fgRows = [];
  const MAX_ROWS = 600;
  const STRIP_N = 16;         /* detailed sub-bands tiled across the whole range */
  let strips = [];            /* { lo, span, rows, sock, start } */

  let drag = null;
  let axisDrag = null;
  let sendTimer = null;
  let inited = false;
  let anim = null;
  let curDT = DT;
  let lastDataAt = 0;
  let seqPending = false;
  let lastLineHash = 0;

  let lastRedraw = 0;
  let redrawTimer = null;
  let tickTimer = null;
  let lastAppendedData = 0;

  let imgCarrier = null;
  let imgLower = null;
  let imgUpper = null;
  let imgLowerHover = null;
  let imgUpperHover = null;
  let hoverEdge = null;
  let lastRenderMs = 0;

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

  function windowFor(b, zoom, start) {
    const span = b.samplerate / Math.pow(2, zoom);
    const unit = b.samplerate / Math.pow(2, b.maxzoom) / DATA;
    const center = b.centerfreq - b.samplerate / 2 + start * unit + span / 2;
    return { center, span };
  }

  function startFor(b, zoom, freq) {
    const span = b.samplerate / Math.pow(2, zoom);
    const unit = b.samplerate / Math.pow(2, b.maxzoom) / DATA;
    const align = Math.pow(2, b.maxzoom - zoom);
    let start = (freq - b.centerfreq + b.samplerate / 2 - span / 2) / unit;
    start = Math.round(start / align) * align;

    const maxStart = (DATA << b.maxzoom) - (DATA << (b.maxzoom - zoom));
    if (!isFinite(start)) return 0;
    return Math.max(0, Math.min(maxStart, start));
  }

  function state() {
    if (anim) return animState();
    return viewState(want);
  }

  function animState() {
    const b = bandInfo();
    if (!b) return null;
    const zoom = anim.z;
    const baseSpan = (sourceType === 'kiwi' ? kiwiMeta.bandwidth : b.samplerate) / Math.pow(2, zoom);
    const half = baseSpan / 2;
    const center = sourceType === 'kiwi'
      ? Math.max(half, Math.min(kiwiMeta.bandwidth - half, anim.c))
      : anim.c;
    const span = baseSpan;
    if (sourceType === 'kiwi') {
      const raw = root.IQ && root.IQ.running ? root.IQ.freq : center;
      return {
        band: 0, zoom, cf: center, maxzoom: 14, samplerate: kiwiMeta.bandwidth,
        center, span, freq: raw, raw,
        mode: root.IQ && root.IQ.mode ? root.IQ.mode.toUpperCase() : mode,
        lo: root.IQ && root.IQ.running ? root.IQ.lo : -5,
        hi: root.IQ && root.IQ.running ? root.IQ.hi : 5,
        base: null,
      };
    }
    return {
      band: b.band,
      zoom,
      start: 0,
      maxzoom: b.maxzoom,
      samplerate: b.samplerate,
      center,
      span,
      freq: b.freq,
      raw: b.raw,
      mode: b.mode,
      lo: b.lo,
      hi: b.hi,
      base: b,
    };
  }

  function viewState(v) {
    const b = bandInfo();

    if (sourceType === 'kiwi') {
      if (!b) return null;
      const zoom = Math.max(0, Math.min(14, v.zoom));
      const span = kiwiMeta.bandwidth / Math.pow(2, zoom);
      const half = span / 2;
      const cf = Math.max(half, Math.min(kiwiMeta.bandwidth - half, Number.isFinite(v.cf) ? v.cf : kiwiMeta.cf));
      const raw = root.IQ && root.IQ.running ? root.IQ.freq : cf;
      return {
        band: 0,
        zoom,
        cf,
        maxzoom: 14,
        samplerate: kiwiMeta.bandwidth,
        center: cf,
        span,
        freq: raw,
        raw,
        mode: root.IQ && root.IQ.mode ? root.IQ.mode.toUpperCase() : mode,
        lo: root.IQ && root.IQ.running ? root.IQ.lo : -5,
        hi: root.IQ && root.IQ.running ? root.IQ.hi : 5,
        base: null,
      };
    }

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

  /* Catmull-Rom sampling inside one stored row (smooth upscale) */
  function sampleCubic(e, pos) {
    const i = Math.floor(pos);
    const t = pos - i;
    let i0 = i - 1;
    let i1 = i;
    let i2 = i + 1;
    let i3 = i + 2;
    i0 = i0 < 0 ? 0 : i0 >= DATA ? DATA - 1 : i0;
    i1 = i1 < 0 ? 0 : i1 >= DATA ? DATA - 1 : i1;
    i2 = i2 < 0 ? 0 : i2 >= DATA ? DATA - 1 : i2;
    i3 = i3 < 0 ? 0 : i3 >= DATA ? DATA - 1 : i3;
    const p0 = e.b[i0];
    const p1 = e.b[i1];
    const p2 = e.b[i2];
    const p3 = e.b[i3];
    return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
  }

  /* linear interpolation inside one stored row */
  function sampleRow(e, f) {
    const pos = ((f - e.lo) / e.span) * DATA - 0.5;
    return sampleCubic(e, pos);
  }

  /* last row not newer than t */
  function rowAt(list, t) {
    if (!list.length) return null;
    if (t < list[0].t - DT * 3) return null;
    if (t >= list[list.length - 1].t) return list[list.length - 1];
    let lo = 0;
    let hi = list.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (list[mid].t <= t) lo = mid;
      else hi = mid - 1;
    }
    return list[lo];
  }

  function covers(e, f) {
    return e && f >= e.lo && f <= e.lo + e.span;
  }

  /* fine-grained row that covers f at time t, if it was captured */
  function stripIndexFor(f) {
    if (!strips.length) return -1;
    const s0 = strips[0];
    const idx = Math.floor((f - s0.lo) / s0.span);
    return idx >= 0 && idx < strips.length ? idx : -1;
  }

  function stripPick(t, f, refs) {
    const idx = stripIndexFor(f);
    if (idx < 0) return null;
    const row = refs ? refs[idx] : rowAt(strips[idx].rows, t);
    return row && covers(row, f) ? row : null;
  }

  /* a row captured at a much wider span is history, not detail:
     dim it so a stretched picture does not pretend to be the zoomed one */
  function rowDim(row, viewSpan) {
    if (sourceType !== 'kiwi' || !row || !viewSpan) return 1;
    const ratio = row.span / viewSpan;
    if (ratio <= 1.5) return 1;
    return Math.max(0.15, Math.pow(ratio, -0.7));
  }

  /* value of one stored row at frequency f, in palette units */
  function entryValue(e, f, viewSpan) {
    let v = sampleCubic(e, ((f - e.lo) / e.span) * DATA - 0.5);
    if (e.db) {
      const range = Math.max(10, kiwiDmax - kiwiDmin);
      v = (v + kiwiCal - kiwiDmin) / range * 255;
    }
    return v * rowDim(e, viewSpan);
  }

  /* value for frequency f at time t: foreground detail, then mosaic, then overview */
  function valueAt(t, f, freshFg, viewSpan) {
    const fg = rowAt(fgRows, t);
    if (fg && covers(fg, f) && (!freshFg || t - fg.t <= FG_FRESH)) {
      return entryValue(fg, f, viewSpan);
    }
    const fine = stripPick(t, f);
    if (fine) return entryValue(fine, f, viewSpan);
    const bg = rowAt(bgRows, t);
    if (bg && covers(bg, f)) return entryValue(bg, f, viewSpan);
    return 0;
  }

  /* repaint the whole visible history for the current view */
  function renderAll() {
    if (!g) return;
    const started = (root.performance && root.performance.now) ? root.performance.now() : 0;
    const st = state();
    const img = g.createImageData(RW, H);
    const px = new Uint32Array(img.data.buffer);

    if (st && st.span) {
      const lo = st.center - st.span / 2;
      const now = Date.now();
      const b = bandInfo();
      const s0 = strips[0];
      const bandLo = s0 ? s0.lo : (b ? b.centerfreq - b.samplerate / 2 : 0);
      const stripSpan = s0 ? s0.span : 1;
      const refs = new Array(strips.length);

      let bi = 0;
      let fi = 0;
      const bgStart = bgRows.length ? bgRows[0].t : Infinity;
      const fgStart = fgRows.length ? fgRows[0].t : Infinity;

      for (let y = 0; y < H; y++) {
        const t = now - (H - 1 - y) * curDT;
        while (bi + 1 < bgRows.length && bgRows[bi + 1].t <= t) bi++;
        while (fi + 1 < fgRows.length && fgRows[fi + 1].t <= t) fi++;
        const bg = bgRows.length && t >= bgStart - DT * 3 ? bgRows[bi] : null;
        const fg = fgRows.length && t >= fgStart - DT * 3 ? fgRows[fi] : null;
        const bgLo = bg ? bg.lo : 0;
        const bgSpan = bg ? bg.span : 1;
        const fgLo = fg ? fg.lo : 0;
        const fgSpan = fg ? fg.span : 1;
        const dst = y * RW;

        for (let s = 0; s < strips.length; s++) refs[s] = rowAt(strips[s].rows, t);

        for (let x = 0; x < RW; x++) {
          const f = lo + ((x + 0.5) / RW) * st.span;
          let v = 0;
          if (fg && f >= fgLo && f <= fgLo + fgSpan) {
            v = entryValue(fg, f, st.span);
          } else {
            const idx = Math.floor((f - bandLo) / stripSpan);
            const fine = idx >= 0 && idx < strips.length ? refs[idx] : null;
            if (fine && covers(fine, f)) {
              v = entryValue(fine, f, st.span);
            } else if (bg && f >= bgLo && f <= bgLo + bgSpan) {
              v = entryValue(bg, f, st.span);
            }
          }
          px[dst + x] = lut[v < 0 ? 0 : v > 255 ? 255 : Math.round(v)];
        }
      }
    }
    g.putImageData(img, 0, 0);
    lastRenderMs = ((root.performance && root.performance.now) ? root.performance.now() : 0) - started;
  }

  function scheduleRedraw() {
    const wait = 45 - (Date.now() - lastRedraw);
    if (wait <= 0) {
      lastRedraw = Date.now();
      renderAll();
      return;
    }
    if (redrawTimer) return;
    redrawTimer = setTimeout(() => {
      redrawTimer = null;
      lastRedraw = Date.now();
      renderAll();
    }, wait);
  }

  /* one row of scrolling: newest data at the bottom edge */
  function scroll() {
    if (!g) return;
    if (!bgRows.length && !fgRows.length && !strips.length) return;

    g.drawImage(canvas, 0, 1, RW, H - 1, 0, 0, RW, H - 1);

    const st = state();
    if (!st) return;
    const lo = st.center - st.span / 2;
    const now = Date.now();
    const img = g.createImageData(RW, 1);
    const px = new Uint32Array(img.data.buffer);
    for (let x = 0; x < RW; x++) {
      const f = lo + ((x + 0.5) / RW) * st.span;
      const v = valueAt(now, f, true, st.span);
      px[x] = lut[v < 0 ? 0 : v > 255 ? 255 : Math.round(v)];
    }
    g.putImageData(img, 0, H - 1);
    rows++;
  }

  /* rows scroll at a fixed cadence whenever new data has arrived */
  /* one display line from the newest rows, exactly like the Kiwi client:
     every accepted row becomes the next line, no time remapping */
  function seqLine() {
    if (!g) return;

    const st = state();
    if (!st) return;
    const lo = st.center - st.span / 2;
    const fg = fgRows.length ? fgRows[fgRows.length - 1] : null;
    const refs = strips.map((s) => (s.rows.length ? s.rows[s.rows.length - 1] : null));
    const img = g.createImageData(RW, 1);
    const px = new Uint32Array(img.data.buffer);

    for (let x = 0; x < RW; x++) {
      const f = lo + ((x + 0.5) / RW) * st.span;
      let v = 0;
      if (fg && covers(fg, f)) {
        v = entryValue(fg, f, st.span);
      } else {
        const s0 = strips[0];
        if (s0) {
          const idx = Math.floor((f - s0.lo) / s0.span);
          const row = idx >= 0 && idx < refs.length ? refs[idx] : null;
          if (row && covers(row, f)) v = entryValue(row, f, st.span);
        }
      }
      px[x] = lut[v < 0 ? 0 : v > 255 ? 255 : Math.round(v)];
    }

    /* do not scroll a line that is pixel-identical to the previous one */
    let h = 2166136261;
    for (let x = 0; x < RW; x += 2) h = ((h ^ px[x]) * 16777619) >>> 0;
    if (h === lastLineHash) return;
    lastLineHash = h;

    g.drawImage(canvas, 0, 1, RW, H - 1, 0, 0, RW, H - 1);
    g.putImageData(img, 0, H - 1);
    rows++;
  }

  function tick() {
    if (!running) return;
    let lastData = 0;
    if (bgRows.length) lastData = Math.max(lastData, bgRows[bgRows.length - 1].t);
    if (fgRows.length) lastData = Math.max(lastData, fgRows[fgRows.length - 1].t);
    for (const s of strips) {
      if (s.rows.length) lastData = Math.max(lastData, s.rows[s.rows.length - 1].t);
    }

    /* match the scroll step to the actual row rate so rows are not repeated */
    if (sourceType === 'kiwi' && fgRows.length > 8) {
      const n = Math.min(24, fgRows.length - 1);
      const dt = (fgRows[fgRows.length - 1].t - fgRows[fgRows.length - 1 - n].t) / n;
      if (dt > 10) curDT = Math.max(25, Math.min(130, dt));
    } else {
      curDT = DT;
    }

    if (lastData > lastAppendedData) {
      lastAppendedData = lastData;
      lastDataAt = Date.now();
      if (sourceType !== 'kiwi') scroll();
      else seqPending = true;
    }
    if (sourceType === 'kiwi' && seqPending) {
      seqPending = false;
      seqLine();
    }
    tickTimer = setTimeout(tick, sourceType === 'kiwi' ? DT : Math.max(20, Math.min(DT, curDT / 2)));
  }

  /* explain a black panel instead of leaving it silently empty */
  function drawNotice(text) {
    if (!g || !canvas) return;
    const cw = canvas.width;
    const ch = canvas.height;
    g.fillStyle = 'rgba(6, 5, 3, .72)';
    g.fillRect(0, ch / 2 - 26, cw, 52);
    g.fillStyle = '#cbb58c';
    g.font = '600 22px "Courier New", monospace';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, cw / 2, ch / 2);
    g.textAlign = 'left';
  }

  function fmt(f) {
    return f >= 1000 ? (f / 1000).toFixed(3) + ' МГц' : f.toFixed(1) + ' кГц';
  }

  function drawAxis(st) {
    if (!ga) return;
    ga.setTransform(1, 0, 0, 1, 0, 0);
    ga.clearRect(0, 0, AXIS_W, AXIS);
    ga.fillStyle = '#0b0805';
    ga.fillRect(0, 0, AXIS_W, AXIS);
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
      const x = ((f - lo) / (hi - lo)) * AXIS_W;
      ga.beginPath();
      ga.moveTo(x, 12);
      ga.lineTo(x, 14);
      ga.stroke();
      const label = st.span > 2000 ? (f / 1000).toFixed(1) : f.toFixed(0);
      ga.fillText(label, Math.max(18, Math.min(AXIS_W - 18, x)), 7);
    }

    /* markers exactly as the receiver draws them: yellow carrier line 1x18,
       yellow passband line at +2, 11x18 edge arrows, all at y=15 */
    const ppk = st.span / AXIS_W;
    const startPx = Math.round(st.lo / ppk);
    const width = Math.max(1, Math.round(st.hi / ppk) - startPx + 1);
    const cx = (st.raw - st.center) / ppk + AXIS_W / 2;
    const passLeft = cx + startPx;
    const passRight = passLeft + width;

    ga.fillStyle = '#ffff00';
    ga.fillRect(Math.round(passLeft), MARK_Y + 2, width, 1);

    if (hoverEdge === 'lo' && imgLowerHover) ga.drawImage(imgLowerHover, Math.round(passLeft) - imgLowerHover.width, MARK_Y);
    else if (imgLower) ga.drawImage(imgLower, Math.round(passLeft) - imgLower.width, MARK_Y);
    else grip(ga, passLeft, -1);

    if (hoverEdge === 'hi' && imgUpperHover) ga.drawImage(imgUpperHover, Math.round(passRight), MARK_Y);
    else if (imgUpper) ga.drawImage(imgUpper, Math.round(passRight), MARK_Y);
    else grip(ga, passRight, 1);

    if (imgCarrier) {
      ga.drawImage(imgCarrier, Math.round(cx), MARK_Y);
    } else {
      ga.fillStyle = '#ffff00';
      ga.fillRect(Math.round(cx), MARK_Y, 1, MARK_H);
    }
  }

  function grip(ctx, x, dir) {
    const y = MARK_Y + MARK_H / 2;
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
    if (sourceType === 'kiwi') {
      /* move only the tuning marker; the waterfall window stays put */
      if (root.IQ) root.IQ.setFreq(freq);
      syncReadout();
      return;
    }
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
    if (sourceType === 'kiwi') {
      if (root.IQ) root.IQ.setBand(lo, hi);
      drawAxis(state());
      return;
    }
    try {
      const w = receiver();
      if (!w) return;
      if (hi - lo < 0.05) return;
      if (hi - lo > 30) hi = lo + 30;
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
    if (sourceType === 'kiwi') {
      if (root.IQ) root.IQ.setMode(m.toLowerCase());
      mode = m;
      drawAxis(state());
      updateReadout(state());
      return;
    }
    try { receiver().set_mode(m); } catch (e) { /* no receiver */ }
    mode = m;
  }

  /* ---------- view ---------- */

  function setView(zoom, param) {
    if (!running) return;
    if (sourceType === 'kiwi') {
      if (zoom === want.zoom && param === want.cf) return;
    } else {
      if (zoom === want.zoom && param === want.start) return;
    }

    /* zooming keeps the captured history: it is rescaled, and fresh rows
       refine it as they arrive */

    if (sourceType === 'kiwi') {
      want = { zoom, cf: param };
    } else {
      want = { zoom, start: param };
    }
    if (sendTimer) clearTimeout(sendTimer);
    sendTimer = setTimeout(() => {
      sendTimer = null;
      sendView();
    }, 60);
    lastLineHash = 0;
    if (sourceType === 'kiwi' && strips.length) kiwiRequestView();
    scheduleRedraw();
  }

  function viewCenter() {
    const st = state();
    return st ? st.center : 0;
  }

  function setCenter(zoom, center) {
    if (sourceType === 'kiwi') {
      const half = kiwiMeta.bandwidth / Math.pow(2, zoom) / 2;
      const cf = Math.max(half, Math.min(kiwiMeta.bandwidth - half, center));
      setView(zoom, cf);
      return;
    }
    const b = bandInfo();
    if (!b) return;
    setView(zoom, startFor(b, zoom, center));
  }

  function zoomFull() {
    if (sourceType === 'kiwi') {
      const f = root.IQ && root.IQ.running ? root.IQ.freq : want.cf;
      setView(0, f);
    } else {
      setView(0, 0);
    }
    syncReadout();
  }

  function showBand(band) {
    const st = state();
    if (!st) return;
    const width = band.max - band.min;
    let zoom = 0;
    while (zoom < st.maxzoom && st.samplerate / Math.pow(2, zoom) > width * 1.6) zoom++;
    const center = (band.min + band.max) / 2;
    setCenter(zoom, center);
    tune(center);
  }

  function syncReadout() {
    const st = state();
    drawAxis(st);
    updateReadout(st);
  }

  /* ---------- streams ---------- */

  function openStream(kind) {
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    const qs = kind === 'bg'
      ? '?zoom=0&start=0&bg=1'
      : '?zoom=' + want.zoom + '&start=' + want.start;

    const sock = new WebSocket(proto + location.host + '/wf' + qs);
    sock.binaryType = 'arraybuffer';

    sock.onmessage = (e) => {
      if (typeof e.data === 'string') {
        if (e.data === 'ready') {
          ready = true;
          if (kind === 'fg') sendView();
          return;
        }
        if (kind !== 'fg') return;
        try {
          const msg = JSON.parse(e.data);
          if (msg && Number.isFinite(msg.zoom) && Number.isFinite(msg.start)) {
            fgView = { zoom: msg.zoom, start: msg.start };
            view = { zoom: msg.zoom, start: msg.start };
            if (msg.zoom === want.zoom) want = { zoom: msg.zoom, start: msg.start };
            scheduleRedraw();
            syncReadout();
          }
        } catch (err) { /* not ours */ }
        return;
      }

      const row = new Uint8Array(e.data);
      if (row.length !== DATA) return;

      const b = bandInfo();
      if (!b) return;

      if (kind === 'bg') {
        bgRows.push({
          t: Date.now(),
          b: row,
          lo: b.centerfreq - b.samplerate / 2,
          span: b.samplerate,
        });
        if (bgRows.length > MAX_ROWS) bgRows.shift();
        return;
      }

      const w = windowFor(b, fgView.zoom, fgView.start);
      fgRows.push({ t: Date.now(), b: row, lo: w.center - w.span / 2, span: w.span });
      if (fgRows.length > MAX_ROWS) fgRows.shift();
    };

    sock.onclose = () => {
      if (!running) return;
      setTimeout(() => {
        if (!running) return;
        if (kind === 'bg') bgSock = openStream('bg');
        else fgSock = openStream('fg');
      }, 1500);
    };

    return sock;
  }

  function sendView() {
    if (sourceType === 'kiwi') return;   /* the W/F link is busy cycling detail strips */
    if (!fgSock || fgSock.readyState !== 1) return;
    try {
      fgSock.send(JSON.stringify({ zoom: want.zoom, start: want.start }));
    } catch (e) { /* socket closing */ }
  }

  function sync() {
    if (!running) { syncRunning = false; return; }
    if (sourceType !== 'kiwi') {
      const b = bandInfo();
      if (b && !strips.length) buildStrips(b);

      /* station switched band: adopt its own zoom/start once */
      if (b && b.band !== lastBand) {
        lastBand = b.band;
        mode = b.mode;
        buildStrips(b);
        if (b.zoom !== view.zoom || b.start !== view.start) {
          view = { zoom: b.zoom, start: b.start };
          fgView = { zoom: b.zoom, start: b.start };
          want = { zoom: b.zoom, start: b.start };
          sendView();
          scheduleRedraw();
        }
      }
    }
    syncReadout();
    if (running && lastDataAt && Date.now() - lastDataAt > 5000) {
      if (sourceType === 'kiwi') drawNotice('Kiwi: нет строк — CONNECT или другой хост');
      else if (sourceType === 'websdr') drawNotice('WebSDR: нет строк');
    }
    setTimeout(sync, 700);
  }

  /* ---------- KiwiSDR wideband waterfall ---------- */

  function buildKiwiStrips() {
    strips = [];
    const n = 8;
    const zoom = kiwiZoom;
    const span = kiwiMeta.bandwidth / Math.pow(2, zoom);
    for (let k = 0; k < n; k++) {
      strips.push({
        lo: k * span,
        span,
        rows: [],
        cf: k * span + span / 2,
        zoom,
        sock: null,
      });
    }
    kiwiTarget = 0;
  }

  function kiwiSendViewCommand() {
    if (!kiwiSock || kiwiSock.readyState !== 1) return;
    const st = state();
    if (!st) return;
    const zoom = Math.max(0, Math.min(14, Math.round(want.zoom)));
    const cf = st.center;
    kiwiReqZoom = zoom;
    /* remember the exact window the receiver is asked for: rows must be stored
       against it, not against a later gesture */
    kiwiViewWindow = { lo: cf - st.span / 2, span: st.span };
    try { kiwiSock.send(JSON.stringify({ zoom, cf })); } catch (e) { /* ignore */ }
  }

  function kiwiRequestView() {
    kiwiMode = 'view';
    kiwiViewTicks = 10;          /* ~3 s of detailed rows for the current window */
    kiwiSendViewCommand();
  }

  function startKiwiCycle() {
    if (kiwiCycle || !strips.length) return;
    kiwiMode = 'view';
    kiwiViewTicks = 10;
    kiwiSendViewCommand();

    kiwiCycle = setInterval(() => {
      if (!running || sourceType !== 'kiwi' || !strips.length) return;
      if (!kiwiSock || kiwiSock.readyState !== 1) return;

      const st = state();
      const viewOnly = st && st.span <= 7500;   /* zoomed in: mosaic cannot help */

      if (viewOnly) {
        if (kiwiMode !== 'view') {
          kiwiMode = 'view';
          kiwiSendViewCommand();
        }
        return;
      }

      if (kiwiMode === 'view') {
        kiwiViewTicks--;
        if (kiwiViewTicks > 0) return;
        kiwiMode = 'strips';
        kiwiTarget = 0;
        const s = strips[0];
        try { kiwiSock.send(JSON.stringify({ zoom: s.zoom, cf: s.cf })); } catch (e) { /* ignore */ }
        return;
      }

      kiwiTarget = (kiwiTarget + 1) % strips.length;
      const s = strips[kiwiTarget];
      try { kiwiSock.send(JSON.stringify({ zoom: s.zoom, cf: s.cf })); } catch (e) { /* ignore */ }

      if (kiwiTarget === strips.length - 1) {
        kiwiMode = 'view';
        kiwiViewTicks = 10;
        kiwiSendViewCommand();
      }
    }, 300);
  }

  function openKiwiWf() {
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    const span0 = kiwiMeta.bandwidth / Math.pow(2, kiwiZoom);
    const cf0 = strips.length ? strips[0].cf : span0 / 2;
    const url = proto + location.host + '/kiwi/wf?host=' + encodeURIComponent(kiwiHost) +
      '&port=' + kiwiPort + '&zoom=' + kiwiZoom + '&cf=' + cf0.toFixed(3);
    const sock = new WebSocket(url);
    sock.binaryType = 'arraybuffer';
    kiwiSock = sock;
    kiwiDebug.state = 'connecting';

    sock.onopen = () => { kiwiDebug.state = 'open'; };
    sock.onerror = () => { kiwiDebug.state = 'error'; };

    sock.onmessage = (e) => {
      if (typeof e.data === 'string') {
        try {
          const m = JSON.parse(e.data);
          if (m && m.type === 'levels') {
            kiwiDebug.mindb = Number.isFinite(m.mindb) ? m.mindb : kiwiDebug.mindb;
            kiwiDebug.maxdb = Number.isFinite(m.maxdb) ? m.maxdb : kiwiDebug.maxdb;
            kiwiDebug.cal = Number.isFinite(m.cal) ? m.cal : kiwiDebug.cal;
            return;
          }
          if (m && m.type === 'wf') {
            kiwiDebug.meta++;
            kiwiTries = 0;
            kiwiMeta.bandwidth = m.bandwidth || kiwiMeta.bandwidth;
            if (!strips.length) {
              buildKiwiStrips();
              startKiwiCycle();
              if (sock.readyState === 1) {
                const s = strips[0];
                sock.send(JSON.stringify({ zoom: s.zoom, cf: s.cf }));
              }
            }
            syncReadout();
          }
        } catch (err) { kiwiDebug.err = String(err); }
        return;
      }

      try {
        const raw = new Uint8Array(e.data);
        if (raw.length !== DATA + 8) { kiwiDebug.err = 'len ' + raw.length; return; }

        /* actual geometry from the server's own frame header */
        const xbin = raw[0] | (raw[1] << 8) | (raw[2] << 16) | (raw[3] << 24);
        const zoom = raw[4] | (raw[5] << 8);
        const bw = kiwiMeta.bandwidth || 30000;
        const unit = bw / (DATA * 16384);          /* kHz per x_bin step */
        const span = bw / Math.pow(2, zoom);
        const lo = xbin * unit;
        const data = raw.subarray(8);
        kiwiDebug.lastZoom = zoom;
        kiwiDebug.lastSpan = span;
        kiwiDebug.lastLo = lo;

        /* Kiwi rows are dBm bytes; auto-contrast them like the WebSDR rows */
        const db = new Float32Array(DATA);
        for (let i = 0; i < DATA; i++) db[i] = data[i] - 255;
        const pick = [];
        for (let i = 0; i < DATA; i += 8) pick.push(db[i]);
        pick.sort((a, b) => a - b);
        const p5 = pick[Math.floor(pick.length * 0.05)];
        const p95 = pick[Math.floor(pick.length * 0.95)];
        if (p95 - p5 > 6) {
          kiwiDmin += (p5 - kiwiDmin) * 0.2;
          kiwiDmax += (p95 - kiwiDmax) * 0.2;
        }
        const range = Math.max(10, kiwiDmax - kiwiDmin);

        /* store dBm, not pre-coloured bytes: the palette is applied at render
           time so rows with different contrast never meet as a colour seam */
        const b = db;
        if (!(range > 0)) return;

        if (kiwiMode === 'view') {
          /* ignore rows from other zooms (strips, previous gestures) */
          if (zoom !== kiwiReqZoom) {
            /* only accept the server's own zoom cap, never a random older row */
            if (zoom < kiwiReqZoom && zoom === 11 && kiwiReqZoom > 11) {
              kiwiReqZoom = 11;
              want = { zoom: 11, cf: lo + span / 2 };
              syncReadout();
            } else {
              return;
            }
          }

          const rowCenter = lo + span / 2;
          const exp = kiwiViewWindow;
          const accept = !exp ||
            (span >= exp.span * 0.5 &&
             Math.abs(rowCenter - (exp.lo + exp.span / 2)) <= Math.max(exp.span, span));
          if (!accept) return;

          fgRows.push({ t: Date.now(), b, lo, span, db: true });
          if (fgRows.length > MAX_ROWS) fgRows.shift();
          seqPending = true;
        } else if (strips.length) {
          const s0 = strips[0];
          let idx = Math.floor(((lo + span / 2) - s0.lo) / s0.span);
          idx = Math.max(0, Math.min(strips.length - 1, idx));
          const s = strips[idx];
          s.rows.push({ t: Date.now(), b, lo, span, db: true });
          if (s.rows.length > 300) s.rows.shift();
          seqPending = true;
        }

        kiwiDebug.rows++;
        kiwiTries = 0;
      } catch (err) { kiwiDebug.err = String(err); }
    };

    sock.onclose = () => {
      kiwiDebug.state = 'closed';
      if (kiwiCycle) { clearInterval(kiwiCycle); kiwiCycle = null; }
      if (!running || sourceType !== 'kiwi') return;
      const wait = Math.min(8000, 1500 * Math.pow(2, kiwiTries++));
      setTimeout(() => {
        if (running && sourceType === 'kiwi') kiwiSock = openKiwiWf();
      }, wait);
    };

    return sock;
  }

  function openStrip(s) {
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    const sock = new WebSocket(proto + location.host + '/wf?zoom=' + s.zoom + '&start=' + s.start);
    sock.binaryType = 'arraybuffer';

    sock.onmessage = (e) => {
      if (typeof e.data === 'string') {
        if (e.data === 'ready') {
          try { sock.send(JSON.stringify({ zoom: s.zoom, start: s.start })); } catch (err) { /* ignore */ }
        }
        return;
      }
      const row = new Uint8Array(e.data);
      if (row.length !== DATA) return;
      s.rows.push({ t: Date.now(), b: row, lo: s.lo, span: s.span });
      if (s.rows.length > 300) s.rows.shift();
    };

    sock.onclose = () => {
      s.sock = null;
      if (!running || sourceType !== 'websdr' || !strips.includes(s)) return;
      setTimeout(() => {
        if (running && sourceType === 'websdr' && strips.includes(s)) s.sock = openStrip(s);
      }, 2000);
    };

    s.sock = sock;
    return sock;
  }

  function buildStrips(b) {
    for (const s of strips) {
      if (s.sock) { try { s.sock.close(); } catch (e) { /* ignore */ } }
    }
    strips = [];
    if (!b) return;

    const zoom = 4;                                   /* 16 windows of 1/16 band */
    const step = DATA << (b.maxzoom - zoom);
    for (let k = 0; k < STRIP_N; k++) {
      const w = windowFor(b, zoom, k * step);
      const s = {
        lo: w.center - w.span / 2,
        span: w.span,
        rows: [],
        start: k * step,
        zoom,
        sock: null,
      };
      strips.push(s);
    }
    for (const s of strips) openStrip(s);
  }

  function closeStreams() {
    for (const s of [bgSock, fgSock, kiwiSock]) {
      if (s) { try { s.close(); } catch (e) { /* ignore */ } }
    }
    for (const s of strips) {
      if (s.sock) { try { s.sock.close(); } catch (e) { /* ignore */ } }
    }
    strips = [];
    if (kiwiCycle) { clearInterval(kiwiCycle); kiwiCycle = null; }
    bgSock = null;
    fgSock = null;
    kiwiSock = null;
    if (tickTimer) { clearTimeout(tickTimer); tickTimer = null; }
    if (sendTimer) { clearTimeout(sendTimer); sendTimer = null; }
    if (redrawTimer) { clearTimeout(redrawTimer); redrawTimer = null; }
  }

  function setSource(type, info, force) {
    if (!g) return;
    const same = type === sourceType && running;
    sourceType = type;
    if (info) {
      if (info.host) kiwiHost = info.host;
      if (info.port) kiwiPort = Number(info.port) || kiwiPort;
    }
    if (same && !force) return;

    closeStreams();
    drag = null;
    axisDrag = null;
    bgRows.length = 0;
    fgRows.length = 0;
    rows = 0;
    lastBand = null;
    lastAppendedData = 0;
    g.fillStyle = '#0b0805';
    g.fillRect(0, 0, RW, H);

    running = true;
    lastDataAt = Date.now();
    lastLineHash = 0;
    if (type === 'kiwi') {
      const f = root.IQ && root.IQ.running ? root.IQ.freq : 10000;
      want = { zoom: 0, cf: f };
      view = { zoom: 0, cf: f };
      kiwiSock = openKiwiWf();
    } else {
      const b = bandInfo();
      view = b ? { zoom: b.zoom, start: b.start } : { zoom: 0, start: 0 };
      fgView = { zoom: view.zoom, start: view.start };
      want = { zoom: view.zoom, start: view.start };
      bgSock = openStream('bg');
      fgSock = openStream('fg');
      buildStrips(b);
    }
    tick();
    startSync();
  }

  function startSync() {
    if (syncRunning) return;
    syncRunning = true;
    sync();
  }

  let syncRunning = false;

  /* ---------- input ---------- */

  function freqAtX(clientX, el) {
    const st = state();
    if (!st || !el) return null;
    const r = el.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    return st.center - st.span / 2 + frac * st.span;
  }

  function axisHit(clientX, clientY) {
    const st = state();
    if (!st || !axis) return 'tune';
    const r = axis.getBoundingClientRect();
    const x = ((clientX - r.left) / r.width) * AXIS_W;
    const y = ((clientY - r.top) / r.height) * AXIS;

    /* markers only respond inside their 18px strip */
    if (y < MARK_Y || y > MARK_Y + MARK_H) return 'tune';

    const ppk = st.span / AXIS_W;
    const startPx = Math.round(st.lo / ppk);
    const width = Math.max(1, Math.round(st.hi / ppk) - startPx + 1);
    const cx = (st.raw - st.center) / ppk + AXIS_W / 2;
    const left = cx + startPx;
    const right = left + width;

    /* the carrier sits above the edges (z-index:2 in the receiver's page) */
    if (Math.abs(x - cx) <= 1.5) return 'bar';
    if (x >= left - 11 && x < left) return 'lo';
    if (x > right && x <= right + 11) return 'hi';
    if (x >= left && x <= right) return 'bar';
    return 'tune';
  }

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
    if (!drag.base && sourceType !== 'kiwi') return;
    if (!drag.span) return;
    const perPixel = drag.span / drag.width;
    setCenter(drag.zoom, drag.center - dx * perPixel);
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
    const dir = e.deltaY < 0 ? 1 : -1;
    smoothZoom(Math.round(st.zoom) + dir, anchor);
  }

  function zoomBy(dir) {
    const st = state();
    if (!st) return;
    const lo = st.center - st.span / 2;
    const hi = st.center + st.span / 2;
    const anchor = st.freq > lo && st.freq < hi ? st.freq : st.center;
    smoothZoom(Math.round(st.zoom) + dir, anchor);
  }

  function panBy(dir) {
    const st = state();
    if (!st) return;
    setCenter(st.zoom, st.center + dir * st.span * 0.5);
  }

  /* animated zoom: the picture eases to the new scale instead of jumping */
  function smoothZoom(z1, anchor) {
    const st = state();
    if (!st) return;
    z1 = Math.max(0, Math.min(st.maxzoom, z1));
    const z0 = anim ? anim.z : st.zoom;
    const c0 = anim ? anim.c : st.center;
    if (z1 === z0) return;

    const base = st.samplerate;
    const span0 = base / Math.pow(2, z0);
    const frac = (anchor - (c0 - span0 / 2)) / span0;
    const span1 = base / Math.pow(2, z1);
    const c1 = anchor - (frac - 0.5) * span1;

    const a = { z0, c0, z1, c1, z: z0, c: c0, t0: null, last: 0 };
    anim = a;

    const finish = () => {
      if (anim !== a) return;
      anim = null;
      setCenter(a.z1, a.c1);
    };
    const guard = setTimeout(finish, 280);

    const step = (t) => {
      if (anim !== a) return;
      if (a.t0 == null) a.t0 = t;
      const k = Math.min(1, (t - a.t0) / 180);
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      a.z = a.z0 + (a.z1 - a.z0) * e;
      a.c = a.c0 + (a.c1 - a.c0) * e;
      if (t - a.last > 50 || k === 1) {
        a.last = t;
        renderAll();
        syncReadout();
      }
      if (k < 1) {
        root.requestAnimationFrame(step);
      } else {
        clearTimeout(guard);
        finish();
      }
    };
    root.requestAnimationFrame(step);
  }

  function onAxisDown(e) {
    const st = state();
    if (!st || !axis) return;
    try { axis.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointer */ }
    const r = axis.getBoundingClientRect();
    axisDrag = {
      hit: axisHit(e.clientX, e.clientY),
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
    else if (axisDrag.hit === 'lo') {
      setFilter(Math.min(axisDrag.lo0 + dx * pp, axisDrag.hi0 - 0.05), axisDrag.hi0);
    } else {
      setFilter(axisDrag.lo0, Math.max(axisDrag.hi0 + dx * pp, axisDrag.lo0 + 0.05));
    }
    syncReadout();
  }

  function onAxisHover(e) {
    if (axisDrag) return;
    const hit = axisHit(e.clientX, e.clientY);
    const edge = hit === 'lo' ? 'lo' : hit === 'hi' ? 'hi' : null;
    axis.style.cursor = 'default';
    if (edge !== hoverEdge) {
      hoverEdge = edge;
      drawAxis(state());
    }
  }

  function onAxisLeave() {
    if (!hoverEdge) return;
    hoverEdge = null;
    drawAxis(state());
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

    if (canvas.width !== RW) canvas.width = RW;
    g = canvas.getContext('2d');
    ga = axis.getContext('2d');
    lut = buildLut();

    const loadImg = (src, set) => {
      const img = new Image();
      img.onload = () => { set(img); syncReadout(); };
      img.src = src;
    };
    loadImg('/sdr/carrier.png', (i) => { imgCarrier = i; });
    loadImg('/sdr/edgelower.png', (i) => { imgLower = i; });
    loadImg('/sdr/edgeupper.png', (i) => { imgUpper = i; });
    loadImg('/sdr/edgelowerbb.png', (i) => { imgLowerHover = i; });
    loadImg('/sdr/edgeupperbb.png', (i) => { imgUpperHover = i; });

    g.fillStyle = '#0b0805';
    g.fillRect(0, 0, RW, H);
    ga.fillStyle = '#0b0805';
    ga.fillRect(0, 0, AXIS_W, AXIS);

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

    if (!inited) {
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
      root.addEventListener('pointerup', () => { drag = null; axisDrag = null; });
      root.addEventListener('pointercancel', () => { drag = null; axisDrag = null; });
      axis.addEventListener('pointermove', (e) => { if (!axisDrag) onAxisHover(e); });
      axis.addEventListener('pointerleave', onAxisLeave);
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

      /* live detailed rows from the IQ FFT are used for audio/decoders only:
         mixing their dB scale into the W/F waterfall causes visible seams */
      inited = true;
    }

    running = false;
    rows = 0;
    lastBand = null;
    lastAppendedData = 0;
    if (!inited) inited = true;

    const b = bandInfo();
    if (b) mode = b.mode;
    setSource('websdr');
  }

  function stop() {
    running = false;
    ready = false;
    syncRunning = false;
    closeStreams();
  }

  function clear() {
    if (!g) return;
    bgRows.length = 0;
    fgRows.length = 0;
    lastAppendedData = 0;
    g.fillStyle = '#0b0805';
    g.fillRect(0, 0, RW, H);
    rows = 0;
  }

  root.WF = {
    start, stop, clear, zoomFull, setMode, showBand, setSource,
    get ready() { return ready; },
    get view() { return { zoom: want.zoom, start: want.start, cf: want.cf, rows, source: sourceType, ws: !!(bgSock && fgSock) || !!kiwiSock }; },
    get layers() { return { bg: bgRows.length, fg: fgRows.length }; },
    get renderMs() { return +lastRenderMs.toFixed(1); },
    get debug() { return Object.assign({}, kiwiDebug, { source: sourceType, strips: strips.length, stripRows: strips.reduce((n, s) => n + s.rows.length, 0), fg: fgRows.length, dt: +curDT.toFixed(1) }); },
    debugRow(y) {
      const st = state();
      if (!st) return null;
      const t = Date.now() - (H - 1 - y) * curDT;
      const f = st.center;
      const fg = rowAt(fgRows, t);
      if (fg && covers(fg, f)) {
        return { kind: 'fg', span: +fg.span.toFixed(1), age: Date.now() - fg.t, dim: +rowDim(fg, st.span).toFixed(2) };
      }
      const fine = stripPick(t, f);
      if (fine) {
        return { kind: 'strip', span: +fine.span.toFixed(1), age: Date.now() - fine.t, dim: +rowDim(fine, st.span).toFixed(2) };
      }
      const bg = rowAt(bgRows, t);
      if (bg && covers(bg, f)) {
        return { kind: 'bg', span: +bg.span.toFixed(1), age: Date.now() - bg.t, dim: +rowDim(bg, st.span).toFixed(2) };
      }
      return { kind: 'none' };
    },
    get fgSpans() {
      const st = state();
      if (!st) return null;
      const map = {};
      for (const r of fgRows) {
        const k = Math.round(r.span);
        map[k] = (map[k] || 0) + 1;
      }
      return { view: +st.span.toFixed(1), map };
    },
    get axisDebug() { return axisDrag ? { span: axisDrag.span, width: axisDrag.width, hit: axisDrag.hit, raw0: axisDrag.raw0 } : null; },
  };

})(typeof window !== 'undefined' ? window : globalThis);
