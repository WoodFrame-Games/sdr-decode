'use strict';

/* RTTY / Baudot (ITA2) decoder for WAV audio. Pure JS, no dependencies.
   Feed it mono samples + sample rate; it finds the FSK tone pair, recovers
   the bit clock from the start/stop framing and decodes ITA2. */

(function (root) {

  const LETTERS = ["\0", "E", "\n", "A", " ", "S", "I", "U", "\r", "D", "R", "J",
    "N", "F", "C", "K", "T", "Z", "L", "W", "H", "Y", "P", "Q",
    "O", "B", "G", "\x1b", "M", "X", "V", "\x1e"];
  const FIGS = ["\0", "3", "\n", "-", " ", "'", "8", "7", "\r", "$", "4", "\a",
    ",", "!", ":", "(", "5", '"', ")", "2", "#", "6", "0", "1",
    "9", "?", "&", "\x1b", ".", "/", ";", "\x1e"];

  const LTRS = 31;
  const FIGS_CODE = 27;
  const DEFAULT_SHIFTS = [170, 425, 450];

  function decimate(x, factor) {
    if (factor <= 1) return x;
    const out = new Float32Array(Math.floor(x.length / factor));
    let acc = 0;
    let o = 0;
    for (let i = 0; i < x.length; i++) {
      acc += x[i];
      if ((i + 1) % factor === 0) {
        out[o++] = acc / factor;
        acc = 0;
      }
    }
    return out;
  }

  function goertzel(seg, fs, f) {
    const c = 2 * Math.cos(2 * Math.PI * f / fs);
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < seg.length; i++) {
      const s0 = seg[i] + c * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    return Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - c * s1 * s2));
  }

  function detectCenter(x, fs, lo = 300, hi = 3000) {
    const n = Math.min(x.length, 4096);
    if (n < 256) return (lo + hi) / 2;
    hi = Math.min(hi, fs * 0.45);
    if (hi <= lo) return fs * 0.25;
    const start = (x.length - n) >> 1;
    const seg = x.subarray(start, start + n);

    let total = 0;
    let weighted = 0;
    for (let f = lo; f <= hi; f += 10) {
      const m = goertzel(seg, fs, f);
      total += m;
      weighted += f * m;
    }
    return total > 1e-9 ? weighted / total : (lo + hi) / 2;
  }

  function envelopePair(x, fs, f1, f2, bw) {
    const r = Math.exp(-Math.PI * bw / fs);
    const w1 = 2 * Math.PI * f1 / fs;
    const w2 = 2 * Math.PI * f2 / fs;
    const a1 = Math.cos(w1) * r;
    const b1 = Math.sin(w1) * r;
    const a2 = Math.cos(w2) * r;
    const b2 = Math.sin(w2) * r;

    let y1r = 0, y1i = 0, y2r = 0, y2i = 0;
    const e1 = new Float32Array(x.length);
    const e2 = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) {
      const v = x[i];
      const n1r = v + (y1r * a1 - y1i * b1);
      const n1i = y1r * b1 + y1i * a1;
      y1r = n1r;
      y1i = n1i;
      const n2r = v + (y2r * a2 - y2i * b2);
      const n2i = y2r * b2 + y2i * a2;
      y2r = n2r;
      y2i = n2i;
      e1[i] = Math.hypot(y1r, y1i);
      e2[i] = Math.hypot(y2r, y2i);
    }
    return [e1, e2];
  }

  function sliceValues(values, bitlen, phase) {
    const out = [];
    for (let i = phase; i < values.length; i += bitlen) out.push(values[Math.floor(i)]);
    return out;
  }

  function parseBaudot(bits) {
    const codes = [];
    let good = 0;
    let bad = 0;
    let i = 0;
    while (i < bits.length - 7) {
      if (bits[i] !== 0) {
        i++;
        continue;
      }
      let code = 0;
      for (let k = 0; k < 5; k++) code |= bits[i + 1 + k] << k;
      if (bits[i + 6] === 1) {
        codes.push(code);
        good++;
        i += 7;
      } else {
        bad++;
        i++;
      }
    }
    return [codes, good, bad];
  }

  function baudotText(codes) {
    const out = [];
    let shift = 'L';
    for (const c of codes) {
      if (c === LTRS) {
        shift = 'L';
        continue;
      }
      if (c === FIGS_CODE) {
        shift = 'F';
        continue;
      }
      const ch = (shift === 'L' ? LETTERS : FIGS)[c];
      if (ch !== '\0') out.push(ch);
    }
    return out.join('');
  }

  function bestAlignment(values, baud, fs) {
    const bitlen = fs / baud;
    let best = null;
    for (let invert = 0; invert < 2; invert++) {
      for (let p = 0; p < 16; p++) {
        const vals = sliceValues(values, bitlen, p * bitlen / 16);
        if (!vals.length) continue;
        const bits = vals.map((v) => ((v > 0 ? 1 : 0) ^ invert));
        const [codes, good, bad] = parseBaudot(bits);
        if (good + bad < 8) continue;
        let margin = 0;
        for (const v of vals) margin += Math.abs(v);
        margin /= vals.length;
        const ratio = good / (good + bad);
        const key = margin * ratio;
        if (!best || key > best.key || (key === best.key && good > best.good)) {
          best = { key, codes, margin, ratio, good };
        }
      }
    }
    return best;
  }

  function decode(samples, fs, baud, shifts) {
    shifts = shifts || DEFAULT_SHIFTS;
    const factor = Math.max(1, Math.floor(fs / 6000));
    const x = decimate(samples, factor);
    fs = fs / factor;

    const fc = detectCenter(x, fs);
    const bw = Math.max(40, baud * 1.4);

    let best = null;
    for (const shift of shifts) {
      const mark = fc + shift / 2;
      const space = fc - shift / 2;
      if (space <= 50 || mark >= fs * 0.48) continue;

      const [em, es] = envelopePair(x, fs, mark, space, bw);
      const q = new Float32Array(x.length);
      for (let i = 0; i < x.length; i++) q[i] = (em[i] - es[i]) / (em[i] + es[i] + 1e-12);

      const found = bestAlignment(q, baud, fs);
      if (found && (!best || found.key > best.key)) {
        found.shift = shift;
        best = found;
      }
    }

    if (!best) return { text: '', ratio: 0, chars: 0, center: fc, shift: 0 };
    return {
      text: baudotText(best.codes),
      ratio: best.ratio,
      chars: best.good,
      center: fc,
      shift: best.shift,
    };
  }

  const api = { decode };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.RTTY = api;

})(typeof window !== 'undefined' ? window : globalThis);
