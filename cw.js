'use strict';

/* CW (Morse) decoder: PCM in, text out. No dependencies.
   Envelope gating is local (per-sample sliding peak), so a single loud click
   or a fading signal does not wipe out the surrounding characters. */

(function (root) {

  const MORSE = {
    '.-': 'A', '-...': 'B', '-.-.': 'C', '-..': 'D', '.': 'E', '..-.': 'F', '--.': 'G',
    '....': 'H', '..': 'I', '.---': 'J', '-.-': 'K', '.-..': 'L', '--': 'M', '-.': 'N',
    '---': 'O', '.--.': 'P', '--.-': 'Q', '.-.': 'R', '...': 'S', '-': 'T', '..-': 'U',
    '...-': 'V', '.--': 'W', '-..-': 'X', '-.--': 'Y', '--..': 'Z',
    '-----': '0', '.----': '1', '..---': '2', '...--': '3', '....-': '4',
    '.....': '5', '-....': '6', '--...': '7', '---..': '8', '----.': '9',
    '.-.-.-': '.', '--..--': ',', '..--..': '?', '-..-.': '/', '-....-': '-',
    '-.--.': '(', '-.--.-': ')', '.-..-.': '"', '---...': ':', '-.-.-.': ';',
    '.--.-.': '@', '-...-': '=', '.-.-.': 'AR', '-...-.-': 'BK', '...-.-': 'SK',
    '...-.': 'VE',
  };

  const MORSE_RU = {
    '.-': 'А', '-...': 'Б', '.--': 'В', '--.': 'Г', '-..': 'Д', '.': 'Е',
    '...-': 'Ж', '--..': 'З', '..': 'И', '.---': 'Й', '-.-': 'К', '.-..': 'Л',
    '--': 'М', '-.': 'Н', '---': 'О', '.--.': 'П', '.-.': 'Р', '...': 'С',
    '-': 'Т', '..-': 'У', '..-.': 'Ф', '....': 'Х', '-.-.': 'Ц', '---.': 'Ч',
    '----': 'Ш', '--.-': 'Щ', '--.--': 'Ъ', '-.--': 'Ы', '-..-': 'Ь',
    '..-..': 'Э', '..--': 'Ю', '.-.-': 'Я',
  };

  /* ---------- wav ---------- */

  function parseWav(arrayBuffer) {
    const dv = new DataView(arrayBuffer);
    if (dv.byteLength < 44 || dv.getUint32(0, false) !== 0x52494646 || dv.getUint32(8, false) !== 0x57415645) {
      throw new Error('это не WAV');
    }

    let off = 12;
    let fmt = null;
    let dataOff = -1;
    let dataLen = 0;

    while (off + 8 <= dv.byteLength) {
      const id = dv.getUint32(off, false);
      const size = dv.getUint32(off + 4, true);
      const body = off + 8;

      if (id === 0x666d7420) {
        const tag = dv.getUint16(body, true);
        fmt = {
          tag,
          channels: dv.getUint16(body + 2, true),
          rate: dv.getUint32(body + 4, true),
          bits: dv.getUint16(body + 14, true),
        };
        /* WAVE_FORMAT_EXTENSIBLE: real format lives in the sub-format GUID */
        if (tag === 0xfffe && size >= 26) {
          fmt.tag = dv.getUint16(body + 24, true);
        }
      } else if (id === 0x64617461) {
        dataOff = body;
        dataLen = size;
      }

      off = body + size + (size & 1);
    }

    if (!fmt || dataOff < 0) throw new Error('битый WAV');

    const { channels, rate, bits, tag } = fmt;
    const isFloat = tag === 3;
    if (!isFloat && tag !== 1) throw new Error('поддерживается только PCM или float WAV');
    if (!rate) throw new Error('в WAV нет частоты дискретизации');

    const bytes = bits / 8;
    if (bytes !== 1 && bytes !== 2 && bytes !== 3 && bytes !== 4) {
      throw new Error('неподдерживаемая разрядность: ' + bits);
    }

    const avail = Math.min(dataLen, dv.byteLength - dataOff);
    const frames = Math.floor(avail / (bytes * channels));
    if (frames < 1) throw new Error('в WAV нет сэмплов');

    const out = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) {
        const p = dataOff + (i * channels + c) * bytes;
        let v;
        if (isFloat) {
          v = bits === 32 ? dv.getFloat32(p, true) : dv.getInt16(p, true) / 32768;
        } else if (bits === 8) {
          v = (dv.getUint8(p) - 128) / 128;
        } else if (bits === 16) {
          v = dv.getInt16(p, true) / 32768;
        } else if (bits === 24) {
          const b0 = dv.getUint8(p);
          const b1 = dv.getUint8(p + 1);
          const b2 = dv.getInt8(p + 2);
          v = ((b2 << 16) | (b1 << 8) | b0) / 8388608;
        } else {
          v = dv.getInt32(p, true) / 2147483648;
        }
        sum += v;
      }
      out[i] = sum / channels;
    }

    return { fs: rate, samples: out };
  }

  /* ---------- dsp ---------- */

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

  function findTone(samples, fs, lo = 200, hi = 3000) {
    const n = Math.min(samples.length, 4096);
    if (n < 256) return (lo + hi) / 2;

    const top = Math.min(hi, fs * 0.45);
    const step = 5;
    const freqs = [];
    for (let f = lo; f <= top; f += step) freqs.push(f);

    const mags = new Float64Array(freqs.length);
    for (let wi = 0; wi < 4; wi++) {
      const start = Math.max(0, Math.floor((samples.length - n) * wi / 3));
      const seg = samples.subarray(start, start + n);
      for (let k = 0; k < freqs.length; k++) {
        const m = goertzel(seg, fs, freqs[k]);
        if (m > mags[k]) mags[k] = m;
      }
    }

    const half = Math.round(100 / step);
    let best = { prom: 0, f: freqs[0] || 800 };
    for (let k = 0; k < freqs.length; k++) {
      const a = Math.max(0, k - half);
      const b = Math.min(freqs.length, k + half + 1);
      const local = Array.from(mags.slice(a, b)).sort((x, y) => x - y);
      const med = local[local.length >> 1] || 1e-9;
      const prom = mags[k] / med;
      if (prom > best.prom) best = { prom, f: freqs[k] };
    }
    return best.f;
  }

  /* envelope of a single tone, plus a local (sliding-max) decision level */
  function keyingRuns(samples, fs, tone, bw) {
    const w = 2 * Math.PI * tone / fs;
    const r = Math.exp(-Math.PI * bw / fs);
    const rotRe = Math.cos(w) * r;
    const rotIm = Math.sin(w) * r;

    let yr = 0;
    let yi = 0;
    const env = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i];
      const nr = v + (yr * rotRe - yi * rotIm);
      const ni = yr * rotIm + yi * rotRe;
      yr = nr;
      yi = ni;
      env[i] = Math.hypot(yr, yi);
    }

    /* light smoothing (~3 ms) so single-sample spikes do not split marks */
    const k = Math.max(1, Math.round(fs * 0.003));
    const sm = new Float32Array(Math.max(0, env.length - k));
    let acc = 0;
    for (let i = 0; i < k && i < env.length; i++) acc += env[i];
    for (let i = 0; i < sm.length; i++) {
      sm[i] = acc / k;
      acc += env[i + k] - env[i];
    }
    if (!sm.length) return [];

    /* threshold from a high percentile, not the maximum: a single loud click
       cannot own more than a couple of percent of the buffer, so it no longer
       sets the level. Fading is handled by the sliding window in LIVE and by
       the windowed pass over long recordings in decode(). */
    const sorted = Float32Array.from(sm).sort();
    const p98 = sorted[Math.floor(sorted.length * 0.98)] || sorted[sorted.length - 1] || 0;
    if (!p98) return [];

    const hi = p98 * 0.45;
    const lo = p98 * 0.18;

    const runs = [];
    const minlen = Math.max(1, Math.round(fs * 0.008));
    let cur = false;
    let start = 0;

    for (let i = 0; i < sm.length; i++) {
      if (cur && sm[i] < lo) {
        runs.push([true, i - start]);
        cur = false;
        start = i;
      } else if (!cur && sm[i] > hi) {
        if (i > start) runs.push([false, i - start]);
        cur = true;
        start = i;
      }
    }
    if (sm.length > start) runs.push([cur, sm.length - start]);

    const clean = [];
    for (const [s, d] of runs) {
      if (clean.length && d < minlen) clean[clean.length - 1][1] += d;
      else if (clean.length && clean[clean.length - 1][0] === s) clean[clean.length - 1][1] += d;
      else clean.push([s, d]);
    }
    return clean;
  }

  function isUnit(d, unit, tolShort, tolLong) {
    const u = d / unit;
    return Math.abs(u - 1) <= tolShort || Math.abs(u - 3) <= tolLong;
  }

  function estimateUnit(clean, fs) {
    const marks = clean.filter(([s, d]) => s && d < fs * 0.25).map(([, d]) => d);
    if (!marks.length) return fs * 0.06;

    const cands = [...new Set(marks.map((d) => Math.round(d / fs * 1000)))].map((ms) => ms * fs / 1000);
    let best = { score: -1, unit: marks[0] };

    for (const cand of cands) {
      if (cand <= 0) continue;
      let ok = 0;
      for (const d of marks) if (isUnit(d, cand, 0.3, 0.9)) ok++;
      const score = ok / marks.length;
      if (score > best.score) best = { score, unit: cand };
    }

    /* refine: average the marks that look like dots, keeps the unit from
       being dragged up by merged characters */
    const dots = marks.filter((d) => d / best.unit > 0.65 && d / best.unit < 1.45);
    if (dots.length >= 2) {
      dots.sort((a, b) => a - b);
      const mid = dots.slice(Math.floor(dots.length * 0.2), Math.ceil(dots.length * 0.8));
      const avg = mid.reduce((a, b) => a + b, 0) / mid.length;
      if (avg > 0) best.unit = avg;
    }

    return best.unit;
  }

  function fitFraction(clean, unit) {
    const marks = clean.filter(([s]) => s).map(([, d]) => d);
    if (!marks.length) return 0;
    let ok = 0;
    for (const d of marks) if (isUnit(d, unit, 0.3, 0.9)) ok++;
    return ok / marks.length;
  }

  function decodeRuns(clean, unit, alphabet) {
    const table = alphabet === 'ru' ? MORSE_RU : null;
    const out = [];
    let sym = '';
    let valid = 0;
    let unknown = 0;
    let letters = 0;
    let et = 0;

    for (const [s, d] of clean) {
      const u = d / unit;
      if (s) {
        sym += u < 1.8 ? '.' : '-';
      } else {
        if (u < 2.0) continue;
        if (sym) {
          const ch = (table && table[sym]) || MORSE[sym];
          if (ch && ch.length === 1) {
            out.push(ch);
            valid++;
            letters++;
            if (ch === 'E' || ch === 'T' || ch === 'Е' || ch === 'Т') et++;
          } else if (ch) {
            out.push(ch);
            valid++;
          } else {
            out.push('[' + sym + '?]');
            unknown++;
          }
        }
        sym = '';
        if (u >= 4.5) out.push('/');
      }
    }

    return { text: out.join(' '), valid, unknown, letters, et };
  }

  function denoiseRuns(clean, unit) {
    const out = [];
    for (const [s, d] of clean) {
      if (s && d < unit * 0.4) {
        if (out.length && !out[out.length - 1][0]) out[out.length - 1][1] += d;
        else out.push([0, d]);
      } else if (out.length && out[out.length - 1][0] === s) {
        out[out.length - 1][1] += d;
      } else {
        out.push([s, d]);
      }
    }
    return out;
  }

  function decodeWindow(samples, fs, tone, alphabet, opts) {
    opts = opts || {};

    /* CW occupies a narrow band; decimating keeps long recordings fast */
    const factor = fs > 12000 ? Math.max(1, Math.floor(fs / 8000)) : 1;
    const x = decimate(samples, factor);
    const rate = fs / factor;

    const t = tone || findTone(x, rate);
    const bws = opts.bw ? [opts.bw] : [15, 25, 40, 60, 90];

    let best = null;
    for (const bw of bws) {
      const clean = keyingRuns(x, rate, t, bw);
      const unit = opts.unitMs ? opts.unitMs * rate / 1000 : estimateUnit(clean, rate);
      if (!unit) continue;

      const den = denoiseRuns(clean, unit);
      const fit = fitFraction(den, unit);
      const res = decodeRuns(den, unit, alphabet);
      const score = fit * Math.max(0, res.valid - 2 * res.unknown);

      if (!best || score > best.score) best = { score, clean: den, unit, bw, fit, res };
    }

    if (!best) {
      return { text: '', tone: t, unitMs: 0, quality: 0, bw: 0, looksLikeText: false, letters: 0 };
    }

    const res = best.res;
    const etShare = res.letters ? res.et / res.letters : 1;
    const looksLikeText = best.fit >= 0.6 &&
      res.letters >= 4 &&
      (etShare < 0.75 || res.letters >= 12) &&
      res.unknown <= res.letters;

    return {
      text: res.text,
      tone: t,
      unitMs: best.unit * 1000 / rate,
      quality: best.fit,
      bw: best.bw,
      looksLikeText,
      letters: res.letters,
    };
  }

  function mergeOverlap(done, next) {
    const a = done.split(' ');
    const b = next.split(' ');
    const max = Math.min(a.length, b.length);
    for (let k = max; k > 0; k--) {
      const tail = a.slice(a.length - k).join(' ');
      const head = b.slice(0, k).join(' ');
      if (tail === head) return done + (b.length > k ? ' ' + b.slice(k).join(' ') : '');
    }
    return done ? done + (next ? ' ' + next : '') : next;
  }

  /* Long recordings are decoded in overlapping windows: fading and level
     changes are then tracked locally instead of one threshold for the file. */
  function decode(samples, fs, tone, alphabet, opts) {
    opts = opts || {};
    const win = Math.round(fs * 15);
    const hop = Math.round(fs * 13);

    if (samples.length <= win + fs * 5) {
      return decodeWindow(samples, fs, tone, alphabet, opts);
    }

    let text = '';
    let quality = 0;
    let letters = 0;
    let toneHz = tone || 0;
    let unitMs = 0;
    let bw = 0;
    let looks = false;

    for (let from = 0; from < samples.length; from += hop) {
      const part = samples.subarray(from, Math.min(samples.length, from + win));
      if (part.length < fs * 2) break;
      const r = decodeWindow(part, fs, tone, alphabet, opts);
      if (r.text) text = mergeOverlap(text, r.text);
      quality = Math.max(quality, r.quality);
      letters += r.letters;
      looks = looks || r.looksLikeText;
      if (r.tone) toneHz = r.tone;
      if (r.unitMs) unitMs = r.unitMs;
      if (r.bw) bw = r.bw;
    }

    return { text, tone: toneHz, unitMs, quality, bw, looksLikeText: looks, letters };
  }

  const api = { parseWav, decode, findTone };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.CW = api;

})(typeof window !== 'undefined' ? window : globalThis);
