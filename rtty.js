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

  function spectrum(x, fs, lo = 300, hi = 3000) {
    const n = Math.min(x.length, 8192);
    if (n < 256) return null;
    hi = Math.min(hi, fs * 0.45);
    if (hi <= lo) return null;

    const start = Math.max(0, (x.length - n) >> 1);
    const seg = x.subarray(start, start + n);
    const step = 10;
    const freqs = [];
    const mags = [];
    for (let f = lo; f <= hi; f += step) {
      freqs.push(f);
      mags.push(goertzel(seg, fs, f));
    }
    return { freqs, mags, step, lo, hi };
  }

  /* RTTY has two carriers (mark and space). The centroid of the band is
     pulled around by noise and by the pair itself, so instead collect the
     prominent peaks and take the midpoint of pairs separated by a plausible
     shift. Falls back to the centroid when no pair is found. */
  function candidates(x, fs, shifts) {
    const sp = spectrum(x, fs);
    if (!sp) return [{ center: 1000, shift: shifts[0] }];

    const { freqs, mags, step } = sp;
    const half = Math.round(120 / step);
    const peaks = [];

    for (let i = 1; i < mags.length - 1; i++) {
      if (!(mags[i] >= mags[i - 1] && mags[i] >= mags[i + 1])) continue;
      const a = Math.max(0, i - half);
      const b = Math.min(mags.length, i + half + 1);
      const local = mags.slice(a, b).sort((p, q) => p - q);
      const med = local[local.length >> 1] || 1e-9;
      const prom = mags[i] / med;
      if (prom >= 2) peaks.push({ f: freqs[i], m: mags[i], prom });
    }

    peaks.sort((p, q) => q.m - p.m);
    const top = peaks.slice(0, 6);

    const out = [];
    for (let i = 0; i < top.length; i++) {
      for (let j = i + 1; j < top.length; j++) {
        const a = top[i].f;
        const b = top[j].f;
        const shift = Math.abs(a - b);
        if (shift < 120 || shift > 900) continue;
        const center = (a + b) / 2;
        if (!out.some((c) => Math.abs(c.center - center) < 20 && Math.abs(c.shift - shift) < 40)) {
          out.push({ center, shift });
        }
      }
    }

    if (!out.length) {
      let total = 0;
      let weighted = 0;
      for (let i = 0; i < mags.length; i++) {
        total += mags[i];
        weighted += freqs[i] * mags[i];
      }
      const center = total > 1e-9 ? weighted / total : (sp.lo + sp.hi) / 2;
      for (const s of shifts) out.push({ center, shift: s });
    }

    return out;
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

  /* sample the middle of a bit; averaging a few samples rejects noise */
  function bitAt(values, pos, invert) {
    const from = Math.max(0, Math.round(pos));
    const to = Math.min(values.length, from + 3);
    let acc = 0;
    let n = 0;
    for (let i = from; i < to; i++) {
      acc += values[i];
      n++;
    }
    if (!n) return 0;
    const v = acc / n > 0 ? 1 : 0;
    return v ^ (invert ? 1 : 0);
  }

  /* UART-style decode: every character resynchronises on its own start bit,
     so a slightly wrong bit rate cannot accumulate drift over a long text */
  function decodeUart(values, bitlen, offset, invert) {
    const codes = [];
    let good = 0;
    let bad = 0;
    let i = offset;
    const limit = values.length - Math.ceil(7 * bitlen);

    while (i < limit) {
      if (bitAt(values, i, invert) !== 0) {
        i += 1;
        continue;
      }
      let code = 0;
      for (let k = 0; k < 5; k++) {
        code |= bitAt(values, i + (1.5 + k) * bitlen, invert) << k;
      }
      const stop = bitAt(values, i + 6.5 * bitlen, invert);
      if (stop === 1) {
        codes.push(code);
        good++;
        i += 7 * bitlen;
      } else {
        bad++;
        i += Math.max(1, bitlen * 0.5);
      }
    }
    return [codes, good, bad];
  }

  function bestAlignment(values, baud, fs) {
    const bitlen = fs / baud;
    let best = null;

    for (let invert = 0; invert < 2; invert++) {
      for (let p = 0; p < 8; p++) {
        const offset = Math.round(p * bitlen / 8);
        const [codes, good, bad] = decodeUart(values, bitlen, offset, invert);
        if (good + bad < 8) continue;

        let margin = 0;
        for (let i = 0; i < values.length; i += 17) margin += Math.abs(values[i]);
        margin /= Math.ceil(values.length / 17);

        const ratio = good / (good + bad);
        const key = margin * ratio;
        if (!best || key > best.key || (key === best.key && good > best.good)) {
          best = { key, codes, margin, ratio, good };
        }
      }
    }
    return best;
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
      /* codes 0 and 30 are NUL/blank, the rest of the control range is
         dropped rather than printed as a letter */
      if (ch === '\0') continue;
      if (ch.length === 1 && ch.charCodeAt(0) < 32 && ch !== '\n' && ch !== '\r') continue;
      out.push(ch);
    }
    return out.join('');
  }

  function decode(samples, fs, baud, shifts) {
    shifts = shifts || DEFAULT_SHIFTS;
    const factor = Math.max(1, Math.floor(fs / 6000));
    const x = decimate(samples, factor);
    fs = fs / factor;

    const bw = Math.max(40, baud * 1.4);
    const tries = candidates(x, fs, shifts);

    let best = null;
    const all = [];
    for (const cand of tries) {
      const mark = cand.center + cand.shift / 2;
      const space = cand.center - cand.shift / 2;
      if (space <= 50 || mark >= fs * 0.48) continue;

      const [em, es] = envelopePair(x, fs, mark, space, bw);
      const q = new Float32Array(x.length);
      for (let i = 0; i < x.length; i++) q[i] = (em[i] - es[i]) / (em[i] + es[i] + 1e-12);

      const found = bestAlignment(q, baud, fs);
      if (found) {
        found.center = cand.center;
        found.shift = cand.shift;
        found.text = baudotText(found.codes);
        found.content = found.text.replace(/[^\p{L}\p{N}]/gu, '').length;
        all.push(found);
      }
    }

    /* a wrong tone pair can frame perfectly while carrying nothing but shift
       codes: prefer any candidate that actually produced characters */
    if (all.length) {
      all.sort((a, b) => b.key - a.key);
      best = all.find((c) => c.content > 0) || null;
      if (!best) best = all[0];
    }

    if (!best) {
      const sp = spectrum(x, fs);
      let center = 1000;
      if (sp) {
        let total = 0;
        let weighted = 0;
        for (let i = 0; i < sp.mags.length; i++) {
          total += sp.mags[i];
          weighted += sp.freqs[i] * sp.mags[i];
        }
        if (total > 1e-9) center = weighted / total;
      }
      return { text: '', ratio: 0, chars: 0, center, shift: 0, looksLikeText: false };
    }

    const text = best.text;
    const content = text.replace(/[^\p{L}\p{N}]/gu, '');
    let idle = 0;
    for (const ch of content) if ('VQKX'.includes(ch)) idle++;
    const idleShare = content.length ? idle / content.length : 1;

    /* idle carriers and noise decode to long runs of V/Q/K/X with a perfect
       frame ratio, which is not a message */
    const looksLikeText = content.length >= 6 && best.ratio >= 0.85 && idleShare < 0.6;

    return {
      text,
      ratio: best.ratio,
      chars: best.good,
      center: best.center,
      shift: best.shift,
      looksLikeText,
    };
  }

  const api = { decode };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.RTTY = api;

})(typeof window !== 'undefined' ? window : globalThis);
