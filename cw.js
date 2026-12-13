'use strict';

/* CW (Morse) decoder: WAV in, text out. Pure JS, no dependencies. */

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
    '.--.-.': '@', '-...-': '=', '.-.-.': 'AR', '-...-.-': 'SK', '...-.-': 'VE',
  };

  const MORSE_RU = {
    '.-': 'А', '-...': 'Б', '.--': 'В', '--.': 'Г', '-..': 'Д', '.': 'Е',
    '...-': 'Ж', '--..': 'З', '..': 'И', '.---': 'Й', '-.-': 'К', '.-..': 'Л',
    '--': 'М', '-.': 'Н', '---': 'О', '.--.': 'П', '.-.': 'Р', '...': 'С',
    '-': 'Т', '..-': 'У', '..-.': 'Ф', '....': 'Х', '-.-.': 'Ц', '---.': 'Ч',
    '----': 'Ш', '--.-': 'Щ', '--.--': 'Ъ', '-.--': 'Ы', '-..-': 'Ь',
    '..-..': 'Э', '..--': 'Ю', '.-.-': 'Я',
  };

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
        fmt = {
          format: dv.getUint16(body, true),
          channels: dv.getUint16(body + 2, true),
          rate: dv.getUint32(body + 4, true),
          bits: dv.getUint16(body + 14, true),
        };
      } else if (id === 0x64617461) {
        dataOff = body;
        dataLen = size;
      }
      off = body + size + (size & 1);
    }
    if (!fmt || dataOff < 0) throw new Error('битый WAV');
    if (fmt.format !== 1) throw new Error('поддерживается только PCM WAV');

    const { channels, rate, bits } = fmt;
    const bytes = bits / 8;
    const frames = Math.floor(Math.min(dataLen, dv.byteLength - dataOff) / (bytes * channels));
    const out = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) {
        const p = dataOff + (i * channels + c) * bytes;
        let v;
        if (bits === 16) v = dv.getInt16(p, true) / 32768;
        else if (bits === 8) v = (dv.getUint8(p) - 128) / 128;
        else if (bits === 32) v = dv.getInt32(p, true) / 2147483648;
        else throw new Error('неподдерживаемая разрядность: ' + bits);
        sum += v;
      }
      out[i] = sum / channels;
    }
    return { fs: rate, samples: out };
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

  function keyingRuns(samples, fs, tone, bw = 25) {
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

    const k = Math.max(1, Math.round(fs * 0.003));
    let acc = 0;
    for (let i = 0; i < k; i++) acc += env[i];
    const sm = new Float32Array(env.length - k);
    for (let i = 0; i < sm.length; i++) {
      sm[i] = acc / k;
      acc += env[i + k] - env[i];
    }

    let mx = 0;
    for (let i = 0; i < sm.length; i++) if (sm[i] > mx) mx = sm[i];
    if (!mx) return [];

    const hi = mx * 0.45;
    const lo = mx * 0.18;
    const minlen = Math.round(fs * 0.008);
    const runs = [];
    let cur = false;
    let start = 0;
    let on = [];
    for (let i = 0; i < sm.length; i++) {
      if (cur && sm[i] < lo) cur = false;
      else if (!cur && sm[i] > hi) cur = true;
      on.push(cur);
    }
    cur = on[0];
    for (let i = 0; i < on.length; i++) {
      if (on[i] !== cur) {
        runs.push([cur, i - start]);
        cur = on[i];
        start = i;
      }
    }
    runs.push([cur, on.length - start]);

    const clean = [];
    for (const [s, d] of runs) {
      if (clean.length && d < minlen) clean[clean.length - 1][1] += d;
      else if (clean.length && clean[clean.length - 1][0] === s) clean[clean.length - 1][1] += d;
      else clean.push([s, d]);
    }
    return clean;
  }

  function estimateUnit(clean, fs) {
    const marks = clean.filter(([s, d]) => s && d < fs * 0.2).map(([, d]) => d);
    if (!marks.length) return fs * 0.06;
    /* try each distinct duration as a candidate dot length and keep the one
       that explains the most marks as 1 or 3 units (robust against glitches) */
    const cands = [...new Set(marks.map((d) => Math.round(d / fs * 1000)))].map((ms) => ms * fs / 1000);
    let best = { score: -1, unit: marks[0] };
    for (const cand of cands) {
      let ok = 0;
      for (const d of marks) {
        const u = d / cand;
        if (Math.abs(u - 1) <= 0.3 || Math.abs(u - 3) <= 0.9) ok++;
      }
      const score = ok / marks.length;
      if (score > best.score) best = { score, unit: cand };
    }
    return best.unit;
  }

  function fitFraction(clean, unit) {
    const marks = clean.filter(([s]) => s).map(([, d]) => d);
    if (!marks.length) return 0;
    let ok = 0;
    for (const d of marks) {
      const u = d / unit;
      if (Math.abs(u - 1) <= 0.3 || Math.abs(u - 3) <= 0.9) ok++;
    }
    return ok / marks.length;
  }

  function decodeRuns(clean, unit, alphabet) {
    const table = alphabet === 'ru' ? MORSE_RU : null;
    const out = [];
    let sym = '';
    let valid = 0;
    let unknown = 0;
    for (const [s, d] of clean) {
      const u = d / unit;
      if (s) {
        sym += u < 1.8 ? '.' : '-';
      } else {
        if (u < 1.8) continue;
        if (sym) {
          const ch = (table && table[sym]) || MORSE[sym];
          if (ch) {
            out.push(ch);
            valid++;
          } else {
            out.push('[' + sym + '?]');
            unknown++;
          }
        }
        sym = '';
        if (u >= 5) out.push('/');
      }
    }
    return { text: out.join(' '), valid, unknown };
  }

  function denoiseRuns(clean, unit) {
    const out = [];
    for (const [s, d] of clean) {
      if (s && d < unit * 0.4) {
        /* too short to be a dot: fold it into the surrounding gap */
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

  function decode(samples, fs, tone, alphabet, opts) {
    opts = opts || {};
    const t = tone || findTone(samples, fs);
    const bws = opts.bw ? [opts.bw] : [15, 25, 40, 60, 90];
    let best = null;
    /* the right envelope width depends on the keying speed: narrow filters
       smear fast dots, wide ones merge slow ones. Try a range and keep the
       one that decodes the most valid characters with good 1/3 timing. */
    for (const bw of bws) {
      const clean = keyingRuns(samples, fs, t, bw);
      const unit = opts.unitMs ? opts.unitMs * fs / 1000 : estimateUnit(clean, fs);
      if (!unit) continue;
      const den = denoiseRuns(clean, unit);
      const fit = fitFraction(den, unit);
      const res = decodeRuns(den, unit, alphabet);
      const score = fit * Math.max(0, res.valid - 2 * res.unknown);
      if (!best || score > best.score) best = { score, clean: den, unit, bw, fit, res };
    }
    if (!best) return { text: '', tone: t, unitMs: 0, quality: 0, bw: 0 };
    return {
      text: best.res.text,
      tone: t,
      unitMs: best.unit * 1000 / fs,
      quality: best.fit,
      bw: best.bw,
    };
  }

  /* Sliding-window live decoder: feed arbitrary PCM chunks, get growing text. */
  function mergeText(done, next) {
    const max = Math.min(done.length, next.length);
    for (let k = max; k > 0; k--) {
      if (done.endsWith(next.slice(0, k))) return done + next.slice(k);
    }
    return done + next;
  }

  function createLive(fs, onText, alphabet) {
    const maxLen = Math.round(fs * 10);
    const step = Math.round(fs * 3);
    const buf = new Float32Array(maxLen);
    let len = 0;
    let since = 0;
    let committed = '';

    function run() {
      const res = decode(buf.subarray(0, len), fs, undefined, alphabet);
      if (!res.text) return;
      const merged = mergeText(committed, res.text);
      if (merged !== committed) {
        committed = merged;
        onText(committed);
      }
    }

    function feed(chunk) {
      if (chunk.length >= maxLen) {
        buf.set(chunk.subarray(chunk.length - maxLen));
        len = maxLen;
      } else {
        if (len + chunk.length > maxLen) {
          const drop = len + chunk.length - maxLen;
          buf.copyWithin(0, drop, len);
          len -= drop;
        }
        buf.set(chunk, len);
        len += chunk.length;
      }
      since += chunk.length;
      if (since >= step && len >= fs * 2) {
        since = 0;
        run();
      }
    }

    return { feed, flush: run, get text() { return committed; } };
  }

  const api = { parseWav, decode, findTone, createLive };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.CW = api;

})(typeof window !== 'undefined' ? window : globalThis);
