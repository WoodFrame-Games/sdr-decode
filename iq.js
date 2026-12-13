'use strict';

/* KiwiSDR IQ source.

   The relay opens the receiver's SND stream in IQ mode (stereo int16 I/Q,
   ~12 kHz) and forwards it here. This module demodulates locally (AM/USB/LSB/
   CW), plays the audio, feeds the decoders and draws a waterfall straight from
   the FFT of the complex baseband. */

(function (root) {

  const FFT_N = 1024;
  const BINS = FFT_N / 2;         /* 512 bins over the IQ bandwidth */
  const WIDTH = 1024;
  const H = 200;
  const AXIS_H = 26;
  const PITCH = 700;              /* CW sidetone, Hz */

  let ws = null;
  let host = 'kiwisdr.birdsnest.name';
  let port = 8073;
  let freq = 10000;               /* kHz, centre of the IQ window */
  let sampleRate = 12000;
  let mode = 'am';
  let bandLo = -5;
  let bandHi = 5;

  let canvas = null;
  let axis = null;
  let g = null;
  let ga = null;
  let lut = null;

  let ctx = null;
  let gainNode = null;
  let muted = false;
  let nextTime = 0;

  let fftRe = new Float32Array(FFT_N);
  let fftIm = new Float32Array(FFT_N);
  let fftFill = 0;

  let dcX = 0;
  let dcY = 0;
  let lp = 0;
  let cwPhase = 0;
  let dmin = -100;
  let dmax = -30;

  let rows = 0;
  let connected = false;
  let inited = false;

  let freqEl = null;
  let infoEl = null;
  let hostEl = null;
  let modeEl = null;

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
      out[v] = (255 << 24) |
        (Math.max(0, Math.min(255, Math.round(b))) << 16) |
        (Math.max(0, Math.min(255, Math.round(gg))) << 8) |
        Math.max(0, Math.min(255, Math.round(r)));
    }
    return out;
  }

  /* ---------- audio ---------- */

  function ensureAudio() {
    if (ctx) {
      if (ctx.state === 'suspended') ctx.resume();
      return true;
    }
    const AC = root.AudioContext || root.webkitAudioContext;
    if (!AC) return false;
    ctx = new AC();
    gainNode = ctx.createGain();
    gainNode.gain.value = muted ? 0 : 1;
    gainNode.connect(ctx.destination);
    nextTime = 0;
    return true;
  }

  function schedule(chunk) {
    if (!ctx || !gainNode || !chunk.length) return;
    const buf = ctx.createBuffer(1, chunk.length, ctx.sampleRate);
    buf.copyToChannel(chunk, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(gainNode);
    const now = ctx.currentTime;
    if (nextTime < now + 0.04 || nextTime > now + 0.6) nextTime = now + 0.04;
    src.start(nextTime);
    nextTime += buf.duration;
  }

  function resample(chunk) {
    if (!ctx) return chunk;
    const ratio = ctx.sampleRate / sampleRate;
    const n = Math.round(chunk.length * ratio);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const pos = i / ratio;
      const i0 = Math.floor(pos);
      const i1 = i0 + 1 < chunk.length ? i0 + 1 : chunk.length - 1;
      const f = pos - i0;
      out[i] = chunk[i0] + (chunk[i1] - chunk[i0]) * f;
    }
    return out;
  }

  function demod(iq, count) {
    const out = new Float32Array(count);
    const width = Math.max(0.15, (bandHi - bandLo));
    const center = (bandLo + bandHi) / 2;
    const alphaLp = 1 - Math.exp(-2 * Math.PI * (width / 2) * 1000 / sampleRate);
    const w = 2 * Math.PI * center * 1000 / sampleRate;
    const cw = 2 * Math.PI * PITCH / sampleRate;

    for (let i = 0; i < count; i++) {
      let I = iq[i * 2];
      let Q = iq[i * 2 + 1];
      let x;

      if (mode === 'am') {
        x = Math.sqrt(I * I + Q * Q);
      } else {
        /* shift the passband centre to 0 Hz, then take the real part */
        const c = Math.cos(w * i);
        const s = Math.sin(w * i);
        const I2 = I * c + Q * s;
        const Q2 = Q * c - I * s;
        if (mode === 'cw') {
          x = I2 * Math.cos(cw * i) + Q2 * Math.sin(cw * i);
        } else {
          x = I2;
        }
      }

      /* dc block, then a one-pole low pass */
      const y = x - dcX + 0.995 * dcY;
      dcX = x;
      dcY = y;
      lp += alphaLp * (y - lp);
      out[i] = Math.max(-1, Math.min(1, lp * 2));
    }
    return out;
  }

  function processIq(block, count) {
    if (ctx) {
      const audio = demod(block, count);
      const rs = resample(audio);
      schedule(rs);
      root.dispatchEvent(new CustomEvent('kiwi-audio', { detail: rs }));
    }
    for (let i = 0; i < count; i++) {
      fftRe[fftFill] = block[i * 2];
      fftIm[fftFill] = block[i * 2 + 1];
      fftFill++;
      if (fftFill === FFT_N) {
        drawRow(fftRe, fftIm);
        fftRe = new Float32Array(FFT_N);
        fftIm = new Float32Array(FFT_N);
        fftFill = 0;
      }
    }
  }

  /* ---------- FFT waterfall ---------- */

  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len;
      const wr0 = Math.cos(ang);
      const wi0 = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let wr = 1;
        let wi = 0;
        for (let j = 0; j < len / 2; j++) {
          const ur = re[i + j];
          const ui = im[i + j];
          const vr = re[i + j + len / 2] * wr - im[i + j + len / 2] * wi;
          const vi = re[i + j + len / 2] * wi + im[i + j + len / 2] * wr;
          re[i + j] = ur + vr;
          im[i + j] = ui + vi;
          re[i + j + len / 2] = ur - vr;
          im[i + j + len / 2] = ui - vi;
          const nr = wr * wr0 - wi * wi0;
          wi = wr * wi0 + wi * wr0;
          wr = nr;
        }
      }
    }
  }

  function drawRow(re, im) {
    const win = new Float32Array(FFT_N);
    for (let i = 0; i < FFT_N; i++) {
      win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FFT_N - 1));
    }
    for (let i = 0; i < FFT_N; i++) { re[i] *= win[i]; im[i] *= win[i]; }
    fft(re, im);

    const db = new Float32Array(BINS);
    for (let i = 0; i < BINS; i++) {
      const m = Math.hypot(re[i], im[i]) / (FFT_N / 4) + 1e-9;
      db[i] = 20 * Math.log10(m);
    }

    const sample = [];
    for (let i = 0; i < BINS; i += 8) sample.push(db[i]);
    sample.sort((a, b) => a - b);
    const p10 = sample[Math.floor(sample.length * 0.10)];
    const p95 = sample[Math.floor(sample.length * 0.95)];
    dmin += (p10 - dmin) * 0.15;
    dmax += (p95 - dmax) * 0.15;
    const spanDb = Math.max(10, dmax - dmin);

    const out = new Uint8Array(1024);
    for (let x = 0; x < 1024; x++) {
      const pos = (x + 0.5) / 1024 * BINS - 0.5;
      const i0 = Math.max(0, Math.min(BINS - 1, Math.floor(pos)));
      const i1 = Math.min(BINS - 1, i0 + 1);
      const f = pos - i0;
      const v = db[i0] + (db[i1] - db[i0]) * f;
      let q = Math.round((v - dmin) / spanDb * 255);
      out[x] = q < 0 ? 0 : q > 255 ? 255 : q;
    }

    root.dispatchEvent(new CustomEvent('kiwi-iqrow', {
      detail: { b: out, freq, span: sampleRate / 1000 },
    }));

    if (!g) return;
    g.drawImage(canvas, 0, 1, WIDTH, H - 1, 0, 0, WIDTH, H - 1);
    const img = g.createImageData(WIDTH, 1);
    const px = new Uint32Array(img.data.buffer);
    for (let x = 0; x < WIDTH; x++) px[x] = lut[out[x]];
    g.putImageData(img, 0, H - 1);
    rows++;
  }

  function fmtKHz(f) {
    return f >= 1000 ? (f / 1000).toFixed(3) + ' МГц' : f.toFixed(1) + ' кГц';
  }

  function drawAxis() {
    if (!ga) return;
    ga.clearRect(0, 0, WIDTH, AXIS_H);
    ga.fillStyle = '#0b0805';
    ga.fillRect(0, 0, WIDTH, AXIS_H);
    ga.font = '10px "Courier New", monospace';
    ga.fillStyle = 'rgba(203, 181, 140, .85)';
    ga.textAlign = 'center';
    ga.textBaseline = 'middle';

    const half = sampleRate / 2 / 1000;      /* kHz */
    for (let k = -5; k <= 5; k++) {
      const f = half * k / 5;
      const x = ((f + half) / (2 * half)) * WIDTH;
      ga.fillRect(x, 0, 1, 5);
      const label = k === 0 ? '0' : (f > 0 ? '+' : '') + f.toFixed(1);
      ga.fillText(label, Math.max(14, Math.min(WIDTH - 14, x)), AXIS_H - 9);
    }

    /* tuned centre and demodulated band */
    ga.fillStyle = '#ffff00';
    ga.fillRect(WIDTH / 2, 0, 1, 14);
    ga.fillStyle = 'rgba(255, 255, 0, .10)';
    const halfBw = (mode === 'am' ? 5 : mode === 'cw' ? 0.5 : 3) / (2 * half);
    ga.fillRect(WIDTH / 2 - halfBw * WIDTH, 0, halfBw * 2 * WIDTH, 14);
  }

  /* ---------- stream ---------- */

  function wsUrl() {
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    return proto + location.host + '/kiwi?host=' + encodeURIComponent(host) +
      '&port=' + port + '&freq=' + freq.toFixed(3);
  }

  function connect() {
    stop(false);
    if (!ensureAudio()) {
      setInfo('нет AudioContext');
      return;
    }
    setInfo('подключение к ' + host + '…');
    ws = new WebSocket(wsUrl());
    ws.binaryType = 'arraybuffer';

    ws.onmessage = (e) => {
      if (typeof e.data === 'string') {
        let msg;
        try { msg = JSON.parse(e.data); } catch (err) { return; }
        if (msg.type === 'meta') {
          sampleRate = msg.sampleRate || sampleRate;
          freq = msg.freq || freq;
          connected = true;
          updateReadout();
          setInfo('IQ · ' + host + ' · ' + Math.round(sampleRate) + ' Гц');
        } else if (msg.type === 'status') {
          setInfo('kiwi: ' + msg.text);
        }
        return;
      }
      const p = new Int16Array(e.data);
      if (!p.length) return;
      processIq(p, p.length / 2);
    };

    ws.onclose = () => {
      connected = false;
      setInfo('kiwi: соединение закрыто');
    };
    ws.onerror = () => setInfo('kiwi: ошибка соединения');
  }

  function stop(silent) {
    connected = false;
    if (ws) { try { ws.close(); } catch (e) { /* ignore */ } ws = null; }
    if (!silent) setInfo('kiwi: остановлен');
  }

  function sendFreq() {
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify({ freq })); } catch (e) { /* ignore */ }
    }
  }

  function setFreq(f) {
    freq = Math.max(0, Math.min(32000, f));
    sendFreq();
    updateReadout();
  }

  function updateReadout() {
    if (freqEl) freqEl.textContent = fmtKHz(freq);
  }

  function setInfo(text) {
    if (infoEl) infoEl.textContent = text;
  }

  /* ---------- input ---------- */

  function offsetAt(clientX) {
    const r = canvas.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    const half = sampleRate / 2 / 1000;
    return (frac - 0.5) * 2 * half;
  }

  function tuneAt(clientX) {
    setFreq(freq + offsetAt(clientX));
  }

  function onWheel(e) {
    e.preventDefault();
    const step = e.deltaY < 0 ? 0.1 : -0.1;
    setFreq(freq + step);
  }

  function setupInput() {
    if (!canvas) return;
    canvas.addEventListener('pointerdown', (e) => {
      tuneAt(e.clientX);
      e.preventDefault();
    });
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.style.cursor = 'crosshair';

    if (axis) {
      axis.addEventListener('pointerdown', (e) => {
        tuneAt(e.clientX);
        e.preventDefault();
      });
      axis.addEventListener('wheel', onWheel, { passive: false });
      axis.style.cursor = 'crosshair';
    }
  }

  /* ---------- public ---------- */

  function start() {
    canvas = root.document.getElementById('iqCanvas');
    axis = root.document.getElementById('iqAxis');
    freqEl = root.document.getElementById('iqFreq');
    infoEl = root.document.getElementById('iqInfo');
    hostEl = root.document.getElementById('iqHost');
    modeEl = root.document.getElementById('iqMode');

    if (!inited) {
      if (canvas && axis) {
        g = canvas.getContext('2d');
        ga = axis.getContext('2d');
        lut = buildLut();
        g.fillStyle = '#0b0805';
        g.fillRect(0, 0, WIDTH, H);
        drawAxis();
        setupInput();
      }
      if (modeEl) modeEl.addEventListener('change', () => { setMode(modeEl.value); drawAxis(); });
      inited = true;
    }
    if (hostEl && hostEl.value) {
      const parts = hostEl.value.trim().split(':');
      host = parts[0];
      port = Number(parts[1]) || 8073;
    }
    if (modeEl) setMode(modeEl.value);
    updateReadout();
    connect();
  }

  function setMode(m) {
    mode = m;
    const defs = { am: [-5, 5], usb: [0.3, 3], lsb: [-3, -0.3], cw: [-0.8, -0.2] };
    const d = defs[m] || defs.am;
    bandLo = d[0];
    bandHi = d[1];
  }

  root.IQ = {
    start,
    stop: () => stop(false),
    connect,
    setMute(on) {
      muted = !!on;
      if (gainNode) gainNode.gain.value = muted ? 0 : 1;
    },
    setMode,
    setBand(lo, hi) {
      const l = Math.max(-10, Math.min(10, lo));
      const h = Math.max(-10, Math.min(10, hi));
      if (h - l < 0.15) return;
      bandLo = l;
      bandHi = h;
    },
    setFreq,
    get freq() { return freq; },
    get lo() { return bandLo; },
    get hi() { return bandHi; },
    get rate() { return ctx ? ctx.sampleRate : 48000; },
    get mode() { return mode; },
    get host() { return host; },
    get port() { return port; },
    get running() { return connected; },
  };

})(typeof window !== 'undefined' ? window : globalThis);
