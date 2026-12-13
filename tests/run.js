'use strict';

/* Synthetic tests for the decoders and helpers. Run: node tests/run.js */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CW = require(path.join(ROOT, 'cw.js'));
const RTTY = require(path.join(ROOT, 'rtty.js'));
const UTIL = require(path.join(ROOT, 'util.js'));

let passed = 0;
let failed = 0;

function check(name, ok, detail) {
  if (ok) {
    passed++;
    console.log('ok   ' + name);
  } else {
    failed++;
    console.log('FAIL ' + name + (detail ? '  ' + detail : ''));
  }
}

/* ---------- synthetic audio ---------- */

const MORSE_ENC = {
  A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', F: '..-.', G: '--.', H: '....',
  I: '..', J: '.---', K: '-.-', L: '.-..', M: '--', N: '-.', O: '---', P: '.--.',
  Q: '--.-', R: '.-.', S: '...', T: '-', U: '..-', V: '...-', W: '.--', X: '-..-',
  Y: '-.--', Z: '--..', 0: '-----', 1: '.----', 2: '..---', 3: '...--', 4: '....-',
  5: '.....', 6: '-....', 7: '--...', 8: '---..', 9: '----.',
};

const MORSE_RU_ENC = {
  'А': '.-', 'Б': '-...', 'В': '.--', 'Г': '--.', 'Д': '-..', 'Е': '.',
  'Ж': '...-', 'З': '--..', 'И': '..', 'Й': '.---', 'К': '-.-', 'Л': '.-..',
  'М': '--', 'Н': '-.', 'О': '---', 'П': '.--.', 'Р': '.-.', 'С': '...',
  'Т': '-', 'У': '..-', 'Ф': '..-.', 'Х': '....', 'Ц': '-.-.', 'Ч': '---.',
  'Ш': '----', 'Щ': '--.-', 'Ъ': '--.--', 'Ы': '-.--', 'Ь': '-..-',
  'Э': '..-..', 'Ю': '..--', 'Я': '.-.-',
};

function synthCw(text, { wpm = 20, tone = 800, fs = 8000, noise = 0.02, table = MORSE_ENC } = {}) {
  const dot = 1.2 / wpm;
  const els = [];
  for (const ch of text.toUpperCase()) {
    if (ch === ' ') {
      els.push(['gap', 7]);
      continue;
    }
    const code = table[ch];
    if (!code) continue;
    for (let j = 0; j < code.length; j++) {
      els.push([code[j], code[j] === '.' ? 1 : 3]);
      if (j < code.length - 1) els.push(['gap', 1]);
    }
    els.push(['gap', 3]);
  }

  const out = [];
  for (const [kind, n] of els) {
    const cnt = Math.round(fs * dot * n);
    if (kind === 'gap') {
      for (let i = 0; i < cnt; i++) out.push(0);
    } else {
      for (let i = 0; i < cnt; i++) out.push(0.45 * Math.sin(2 * Math.PI * tone * i / fs));
    }
  }
  for (let i = 0; i < out.length; i++) out[i] += (Math.random() * 2 - 1) * noise;
  return { fs, samples: Float32Array.from(out), dot };
}

function synthRtty(text, { baud = 50, mark = 1500, space = 1330, fs = 8000, noise = 0.02 } = {}) {
  const LTRS = 31;
  const FIGS_SHIFT = 27;
  const LETTERS = ['\0', 'E', '\n', 'A', ' ', 'S', 'I', 'U', '\r', 'D', 'R', 'J', 'N', 'F',
    'C', 'K', 'T', 'Z', 'L', 'W', 'H', 'Y', 'P', 'Q', 'O', 'B', 'G', '\x1b', 'M', 'X', 'V', '\x1e'];
  const FIGS = ['\0', '3', '\n', '-', ' ', "'", '8', '7', '\r', '$', '4', '\a', ',', '!',
    ':', '(', '5', '"', ')', '2', '#', '6', '0', '1', '9', '?', '&', '\x1b', '.', '/', ';', '\x1e'];

  const encLetters = {};
  const encFigs = {};
  LETTERS.forEach((ch, i) => {
    if (i > 0 && i !== LTRS && i !== FIGS_SHIFT && ch !== '\n' && ch !== '\r') encLetters[ch] = i;
  });
  FIGS.forEach((ch, i) => {
    if (i > 0 && i !== LTRS && i !== FIGS_SHIFT && ch !== '\n' && ch !== '\r' && !(ch in encLetters)) {
      encFigs[ch] = i;
    }
  });

  const bits = [1, 1, 1, 1, 1, 1, 1, 1];
  let shift = 'L';
  const push = (code) => {
    bits.push(0);
    for (let k = 0; k < 5; k++) bits.push((code >> k) & 1);
    bits.push(1, 1);
  };

  for (const ch of text.toUpperCase()) {
    if (ch in encLetters) {
      if (shift !== 'L') {
        push(LTRS);
        shift = 'L';
      }
      push(encLetters[ch]);
    } else if (ch in encFigs) {
      if (shift !== 'F') {
        push(FIGS_SHIFT);
        shift = 'F';
      }
      push(encFigs[ch]);
    }
  }
  push(LTRS);
  bits.push(1, 1, 1, 1);

  const spb = fs / baud;
  const out = [];
  let phase = 0;
  for (let i = 0; i < bits.length; i++) {
    const f = bits[i] ? mark : space;
    const n = Math.round((i + 1) * spb) - Math.round(i * spb);
    for (let j = 0; j < n; j++) {
      phase += 2 * Math.PI * f / fs;
      out.push(0.45 * Math.sin(phase));
    }
  }
  for (let i = 0; i < out.length; i++) out[i] += (Math.random() * 2 - 1) * noise;
  return { fs, samples: Float32Array.from(out) };
}

function wavBytes(samples, fs, bits = 16) {
  const isFloat = bits === 32;
  const bytes = bits / 8;
  const len = samples.length * bytes;
  const ab = new ArrayBuffer(44 + len);
  const dv = new DataView(ab);
  const wr = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  wr(0, 'RIFF'); dv.setUint32(4, 36 + len, true); wr(8, 'WAVE');
  wr(12, 'fmt '); dv.setUint32(16, 16, true);
  dv.setUint16(20, isFloat ? 3 : 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, fs, true); dv.setUint32(28, fs * bytes, true);
  dv.setUint16(32, bytes, true); dv.setUint16(34, bits, true);
  wr(36, 'data'); dv.setUint32(40, len, true);

  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    const p = 44 + i * bytes;
    if (isFloat) dv.setFloat32(p, v, true);
    else if (bits === 24) {
      const q = Math.round(v * 8388607);
      dv.setUint8(p, q & 0xff);
      dv.setUint8(p + 1, (q >> 8) & 0xff);
      dv.setUint8(p + 2, (q >> 16) & 0xff);
    } else dv.setInt16(p, Math.round(v * 32767), true);
  }
  return ab;
}

const norm = (s) => String(s).toUpperCase().replace(/[^A-Z0-9]/g, '');

/* ---------- CW ---------- */

const CW_TEXT = 'CQ CQ DE DL7NX K';
const CW_EXPECT = norm(CW_TEXT);

for (const wpm of [15, 20, 25, 35, 50]) {
  const { fs, samples } = synthCw(CW_TEXT, { wpm, noise: 0.02 });
  const r = CW.decode(samples, fs);
  check('CW ' + wpm + ' wpm decodes', norm(r.text).includes(CW_EXPECT), JSON.stringify(r.text.slice(0, 40)));
}

{
  const { fs, samples } = synthCw(CW_TEXT, { wpm: 20, noise: 0.1 });
  const r = CW.decode(samples, fs);
  check('CW survives noise 0.1', norm(r.text).includes(CW_EXPECT), JSON.stringify(r.text.slice(0, 40)));
}

{
  const { fs, samples, dot } = synthCw(CW_TEXT, { wpm: 20, noise: 0.02 });
  const at = Math.round(fs * 1.2);
  const clicked = Float32Array.from(samples);
  for (let i = at; i < at + Math.round(fs * 0.004); i++) {
    clicked[i] += 0.95 * Math.sin(2 * Math.PI * 800 * (i - at) / fs);
  }
  const r = CW.decode(clicked, fs);
  check('CW survives a loud click', norm(r.text).includes(CW_EXPECT), JSON.stringify(r.text.slice(0, 40)));
}

{
  const { fs, samples } = synthCw('CQ DE', { wpm: 20, noise: 0.02 });
  const r = CW.decode(samples, fs);
  const unitExpect = 1.2 / 20 * 1000;
  check('CW dot length is close', Math.abs(r.unitMs - unitExpect) < unitExpect * 0.35,
    'got ' + Math.round(r.unitMs) + ' ms, expected ' + Math.round(unitExpect));
}

{
  const { fs, samples } = synthCw('CQ DE', { wpm: 20, noise: 0.02 });
  const r = CW.decode(samples, fs);
  check('CW marks word boundaries', /\/| /.test(r.text), JSON.stringify(r.text));
}

{
  const { fs, samples } = synthCw('ПРИВЕТ МИР', { wpm: 20, noise: 0.02, table: MORSE_RU_ENC });
  const r = CW.decode(samples, fs, undefined, 'ru');
  check('CW cyrillic alphabet', r.text.includes('ПРИВ') || r.text.includes('П Р И В'),
    JSON.stringify(r.text));
}

for (let t = 0; t < 5; t++) {
  const fs = 8000;
  const noise = new Float32Array(fs * 6);
  for (let i = 0; i < noise.length; i++) noise[i] = Math.random() * 2 - 1;
  const r = CW.decode(noise, fs);
  check('CW rejects pure noise #' + t, r.looksLikeText === false, JSON.stringify(r.text.slice(0, 30)));
}

/* ---------- RTTY ---------- */

for (const [baud, text] of [[50, 'CQ TEST DE S1ABC'], [45.45, 'CQ CQ DE DL7NX K']]) {
  const { fs, samples } = synthRtty(text, { baud, noise: 0.03 });
  const r = RTTY.decode(samples, fs, baud);
  check('RTTY ' + baud + ' baud decodes', norm(r.text).includes(norm(text)),
    'center ' + Math.round(r.center) + ' shift ' + r.shift + ' ' + JSON.stringify(r.text));
}

{
  const { fs, samples } = synthRtty('WETTERBERICHT 1013 HPA', { baud: 50, mark: 1200, space: 1650, noise: 0.03 });
  const r = RTTY.decode(samples, fs, 50);
  check('RTTY finds off-centre tone pair', norm(r.text).includes('WETTERBERICHT'),
    'center ' + Math.round(r.center) + ' ' + JSON.stringify(r.text));
}

{
  const fs = 8000;
  const noise = new Float32Array(fs * 4);
  for (let i = 0; i < noise.length; i++) noise[i] = Math.random() * 2 - 1;
  const r = RTTY.decode(noise, fs, 50);
  check('RTTY does not produce valid frames from noise', r.ratio < 0.9, 'ratio ' + r.ratio.toFixed(2));
}

/* ---------- WAV parsing ---------- */

{
  const { fs, samples } = synthCw('CQ DE', { wpm: 20, noise: 0 });
  for (const bits of [16, 24, 32]) {
    const parsed = CW.parseWav(wavBytes(samples, fs.length ? fs : 8000, bits));
    const r = CW.decode(parsed.samples, parsed.fs);
    check('WAV ' + bits + '-bit parses and decodes', norm(r.text).includes('CQDE'), JSON.stringify(r.text));
  }
}

{
  const tooShort = new ArrayBuffer(20);
  let threw = false;
  try { CW.parseWav(tooShort); } catch (e) { threw = true; }
  check('WAV rejects a truncated file', threw);
}

/* ---------- helpers ---------- */

check('parseAction finds JSON in prose',
  UTIL.parseAction('ну вот {"action":"tune","freq":7100} готово')?.freq === 7100);
check('parseAction takes the first of several objects',
  UTIL.parseAction('{"action":"tune","freq":7100} {"action":"stop"}')?.action === 'tune');
check('parseAction survives broken JSON first',
  UTIL.parseAction('{oops} then {"action":"log","text":"x"}')?.text === 'x');
check('mergeText does not duplicate overlap',
  UTIL.mergeText('CQ DE', 'CQ DE DL7') === 'CQ DE DL7');
check('mergeText appends without overlap',
  UTIL.mergeText('CQ DE', 'DL7NX') === 'CQ DE DL7NX');
check('meaningful drops filler noise', UTIL.meaningful('E / T / E / T / E') === '');
check('meaningful keeps cyrillic filler rule', UTIL.meaningful('Е / Т / Е / Т') === '');
check('meaningful keeps real callsigns', UTIL.meaningful('CQ CQ DE DL7NX') !== '');

/* ---------- summary ---------- */

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
