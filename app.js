'use strict';

/* Decoder panel: WAV files, receiver tap or tab audio -> text.
   Agent observer, speech recognition and the AI question are separate paths. */

/* ---------- elements ---------- */

const decoderSel = document.getElementById('decoderSel');
const alphabetSel = document.getElementById('alphabetSel');
const setTone = document.getElementById('setTone');
const setUnit = document.getElementById('setUnit');
const setBw = document.getElementById('setBw');
const setShift = document.getElementById('setShift');
const sdrFrame = document.getElementById('sdr');
const fileInput = document.getElementById('fileInput');
const liveBtn = document.getElementById('liveBtn');
const liveStop = document.getElementById('liveStop');
const clearBtn = document.getElementById('clearBtn');
const out = document.getElementById('out');
const decMeta = document.getElementById('decMeta');
const decToggle = document.getElementById('decToggle');
const decBody = document.getElementById('decBody');
const decArrow = document.getElementById('decArrow');
const speechOut = document.getElementById('speechOut');
const aiOut = document.getElementById('aiOut');

const RELAY_MODE = location.protocol === 'http:' || location.protocol === 'https:';
const PAGE_ORIGIN = location.protocol === 'file:' ? 'null' : location.origin;

sdrFrame.src = (RELAY_MODE ? '/sdr/' : 'http://websdr.ewi.utwente.nl:8901/') +
  '?messageorigin=' + PAGE_ORIGIN;

/* ---------- decoder registry ---------- */

function rttyRun(samples, fs, baud) {
  const sh = parseFloat(setShift.value);
  const shifts = Number.isFinite(sh) && sh > 0 ? [sh] : undefined;
  const r = RTTY.decode(samples, fs, baud, shifts);
  return {
    text: r.text,
    ratio: r.ratio,
    meta: baud + ' бод · центр ' + Math.round(r.center) + ' Гц · сдвиг ' +
      Math.round(r.shift) + ' Гц · ' + r.chars + ' симв.',
  };
}

const DECODERS = {
  cw: {
    name: 'CW',
    run: (samples, fs) => {
      const tone = parseFloat(setTone.value) || undefined;
      const opts = {};
      const unit = parseFloat(setUnit.value);
      if (Number.isFinite(unit) && unit > 0) opts.unitMs = unit;
      const bw = parseFloat(setBw.value);
      if (Number.isFinite(bw) && bw > 0) opts.bw = bw;

      const r = CW.decode(samples, fs, tone, alphabetSel.value, opts);
      return {
        text: r.text,
        looksLikeText: r.looksLikeText,
        meta: 'тон ' + Math.round(r.tone) + ' Гц · точка ' + Math.round(r.unitMs) +
          ' мс · ~' + Math.round(1200 / Math.max(1, r.unitMs)) + ' wpm · полоса ' +
          r.bw + ' Гц · кач. ' + r.quality.toFixed(2) + ' · ' +
          (alphabetSel.value === 'ru' ? 'RU' : 'LAT'),
      };
    },
  },
  rtty50: { name: 'RTTY 50', run: (s, fs) => rttyRun(s, fs, 50) },
  rtty4545: { name: 'RTTY 45.45', run: (s, fs) => rttyRun(s, fs, 45.45) },
};

const current = () => DECODERS[decoderSel.value] || DECODERS.cw;

let lastDecode = null;
let liveSpectrum = null;
let liveBuffer = null;
let liveBufferFs = 0;

/* ---------- decoding (worker when served by the relay) ---------- */

let decodeWorker = null;
let decodeSeq = 0;
const decodePending = new Map();

function ensureWorker() {
  if (!RELAY_MODE || decodeWorker !== null) return decodeWorker;
  try {
    decodeWorker = new Worker('/cw-worker.js');
    decodeWorker.onmessage = (e) => {
      const { id, result, error } = e.data || {};
      const p = decodePending.get(id);
      if (!p) return;
      decodePending.delete(id);
      if (error) p.reject(new Error(error));
      else p.resolve(result);
    };
    decodeWorker.onerror = () => { decodeWorker = null; };
  } catch (e) {
    decodeWorker = null;
  }
  return decodeWorker;
}

function decodeAsync(samples, fs) {
  const w = ensureWorker();
  if (!w) {
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        try { resolve(current().run(samples, fs)); } catch (e) { reject(e); }
      }, 0);
    });
  }

  const id = ++decodeSeq;
  const decoder = decoderSel.value;
  const params = {
    tone: parseFloat(setTone.value) || null,
    unitMs: parseFloat(setUnit.value) || null,
    bw: parseFloat(setBw.value) || null,
    shift: parseFloat(setShift.value) || null,
    alphabet: alphabetSel.value,
  };
  const copy = Float32Array.from(samples);

  return new Promise((resolve, reject) => {
    decodePending.set(id, { resolve, reject });
    w.postMessage({ id, decoder, params, fs, samples: copy }, [copy.buffer]);
    setTimeout(() => {
      if (!decodePending.has(id)) return;
      decodePending.delete(id);
      try { resolve(current().run(samples, fs)); } catch (e) { reject(e); }
    }, 60000);
  });
}

/* ---------- WAV ---------- */

async function handleFile(file) {
  if (!file) return;
  out.textContent = '';
  decMeta.textContent = 'читаю ' + file.name + '…';

  let parsed;
  try {
    const buf = await file.arrayBuffer();
    parsed = CW.parseWav(buf);
  } catch (e) {
    decMeta.textContent = 'не смог: ' + e.message;
    return;
  }

  decMeta.textContent = file.name + ' · декодирую…';
  try {
    const res = await decodeAsync(parsed.samples, parsed.fs);
    lastDecode = { text: res.text, meta: res.meta, decoder: current().name, looksLikeText: !!res.looksLikeText };
    out.textContent = res.text || '(ничего не распознано)';
    decMeta.textContent = file.name + ' · ' + res.meta;
  } catch (e) {
    decMeta.textContent = 'не смог: ' + e.message;
  }
}

fileInput.addEventListener('change', () => handleFile(fileInput.files[0]));

document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) handleFile(f);
});

/* ---------- live decoder ---------- */

let liveCtx = null;
let liveStream = null;
let liveProc = null;
let liveSrc = null;
let liveDecoder = null;
let liveMode = null;          /* 'tap' | 'capture' */
let tapLive = false;

function goertzelMag(seg, fs, f) {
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

function spectrumSummary(samples, fs) {
  const n = Math.min(samples.length, Math.round(fs));
  if (n < 512) return null;
  const seg = samples.subarray(samples.length - n);

  const bins = [];
  let total = 0;
  for (let f = 200; f <= 3000 && f < fs * 0.45; f += 100) {
    const m = goertzelMag(seg, fs, f);
    bins.push({ hz: f, mag: m });
    total += m;
  }
  const mean = total / (bins.length || 1) || 1e-9;

  let rms = 0;
  for (let i = 0; i < seg.length; i++) rms += seg[i] * seg[i];
  rms = Math.sqrt(rms / seg.length);

  bins.sort((a, b) => b.mag - a.mag);
  return {
    rms,
    peaks: bins.slice(0, 5).map((b) => ({ hz: b.hz, rel: Math.round(b.mag / mean) })),
  };
}

/* overlap merge: grows text by the part of `next` that is not already at the
   end of `done`, so sliding windows do not duplicate characters */
const mergeText = UTIL.mergeText;

function makeLive(fs, runFn, onText) {
  const maxLen = Math.round(fs * 10);
  const step = Math.round(fs * 3);
  const buf = new Float32Array(maxLen);
  let len = 0;
  let since = 0;
  let committed = '';

  function run() {
    liveSpectrum = spectrumSummary(buf.subarray(0, len), fs);
    liveBuffer = buf.slice(0, len);
    liveBufferFs = fs;
    const res = runFn(buf.subarray(0, len), fs);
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

  function reset() {
    len = 0;
    since = 0;
    committed = '';
    liveBuffer = null;
    liveSpectrum = null;
  }

  return { feed, reset, flush: run, get text() { return committed; } };
}

function liveOnText(text) {
  out.textContent = text;
  lastDecode = { text, meta: 'LIVE · ' + current().name, decoder: current().name };
}

/* the relay's tap already carries the receiver audio: no tab sharing needed */
function startLiveFromTap() {
  if (liveDecoder) return;
  const rate = 48000;
  liveDecoder = makeLive(rate, (s, fs) => current().run(s, fs), liveOnText);
  tapLive = true;
  liveMode = 'tap';
  liveBtn.hidden = true;
  liveStop.hidden = false;
  decMeta.textContent = 'LIVE · ' + current().name + ' · звук приёмника (tap)';
}

async function startLiveCapture() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    decMeta.textContent = 'LIVE: браузер не умеет захват вкладки';
    return;
  }
  liveBtn.disabled = true;
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    if (!stream.getAudioTracks().length) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error('нет аудио: при выборе вкладки включи «поделиться звуком вкладки»');
    }
    liveStream = stream;
    liveCtx = new AudioContext();
    liveSrc = liveCtx.createMediaStreamSource(stream);
    liveProc = liveCtx.createScriptProcessor(4096, 1, 1);
    liveDecoder = makeLive(liveCtx.sampleRate, (s, fs) => current().run(s, fs), liveOnText);
    liveProc.onaudioprocess = (e) => liveDecoder.feed(e.inputBuffer.getChannelData(0));
    liveSrc.connect(liveProc);
    liveProc.connect(liveCtx.destination);

    const video = stream.getVideoTracks()[0];
    if (video) video.addEventListener('ended', stopLive);

    liveMode = 'capture';
    liveBtn.hidden = true;
    liveStop.hidden = false;
    decMeta.textContent = 'LIVE · ' + current().name + ' · декод раз в 3 с';
  } catch (e) {
    decMeta.textContent = 'LIVE: ' + e.message;
  } finally {
    liveBtn.disabled = false;
  }
}

function startLive() {
  if (source === 'kiwi') { startLiveFromIq(); return; }
  if (tapAvailable()) startLiveFromTap();
  else startLiveCapture();
}

function startLiveFromIq() {
  if (liveDecoder) return;
  if (!window.IQ || !IQ.running) {
    decMeta.textContent = 'LIVE: Kiwi не подключён';
    return;
  }
  liveDecoder = makeLive(IQ.rate, (s, fs) => current().run(s, fs), liveOnText);
  tapLive = true;
  liveMode = 'iq';
  liveBtn.hidden = true;
  liveStop.hidden = false;
  decMeta.textContent = 'LIVE · ' + current().name + ' · Kiwi IQ';
}

function stopLive() {
  tapLive = false;
  try { if (liveProc) liveProc.disconnect(); } catch (e) { /* ignore */ }
  try { if (liveSrc) liveSrc.disconnect(); } catch (e) { /* ignore */ }
  if (liveCtx) liveCtx.close().catch(() => {});
  if (liveStream) liveStream.getTracks().forEach((t) => t.stop());
  liveCtx = liveStream = liveProc = liveSrc = liveDecoder = null;
  liveMode = null;
  liveBtn.hidden = false;
  liveStop.hidden = true;
  decMeta.textContent = 'LIVE остановлен';
  if (agentRunning) agentStop('LIVE остановлен');
}

function tapAvailable() {
  try {
    const w = sdrFrame.contentWindow;
    return RELAY_MODE && !!(w && w.__sdrTap);
  } catch (e) {
    return false;
  }
}

liveBtn.addEventListener('click', startLive);
liveStop.addEventListener('click', stopLive);

clearBtn.addEventListener('click', () => {
  out.textContent = '';
  if (liveDecoder) liveDecoder.reset();
  lastDecode = null;
  decMeta.textContent = 'WAV или LIVE';
});

decToggle.addEventListener('click', (e) => {
  if (e.target.closest('button')) return;
  const closed = decBody.hidden;
  decBody.hidden = !closed;
  decArrow.textContent = closed ? '▾' : '▸';
});

/* receiver PCM: feeds LIVE only when LIVE was started from the tap */
function fromReceiver(e) {
  try {
    return e.source === sdrFrame.contentWindow;
  } catch (err) {
    return false;
  }
}

window.addEventListener('message', (e) => {
  const d = e.data;
  if (!d || d.type !== 'sdr-pcm' || !Array.isArray(d.samples)) return;
  if (!fromReceiver(e)) return;
  if (!tapLive || !liveDecoder) return;
  liveDecoder.feed(Float32Array.from(d.samples));
});

/* ---------- receiver window ---------- */

const pipBody = document.getElementById('pipBody');
const pipToggle = document.getElementById('pipToggle');

const siteBtn = document.getElementById('siteBtn');

function setReceiverVisible(visible) {
  pipBody.hidden = !visible;
  pipToggle.textContent = visible ? '−' : '+';
  siteBtn.classList.toggle('off', !visible);
}

pipToggle.addEventListener('click', () => setReceiverVisible(pipBody.hidden));
siteBtn.addEventListener('click', () => setReceiverVisible(pipBody.hidden));
siteBtn.classList.toggle('off', pipBody.hidden);

/* ---------- AI ---------- */

const aiBtn = document.getElementById('aiBtn');
const aiEndpoint = document.getElementById('aiEndpoint');
const aiModel = document.getElementById('aiModel');
const obsStart = document.getElementById('obsStart');
const obsEnd = document.getElementById('obsEnd');
const obsStep = document.getElementById('obsStep');
const obsDwell = document.getElementById('obsDwell');
const obsStartBtn = document.getElementById('obsStartBtn');
const obsStopBtn = document.getElementById('obsStopBtn');
const obsSaveBtn = document.getElementById('obsSaveBtn');
const obsLog = document.getElementById('obsLog');

const AI_ENDPOINT_DEFAULT = 'http://127.0.0.1:8080/v1/chat/completions';
const AI_MODEL_DEFAULT = 'qwen3-4b';

const AI_SYSTEM_CHAT = 'Ты радионаблюдатель-эксперт по КВ-связи. Тебе дают результат автоматической ' +
  'расшифровки записи и параметры сигнала. Объясни коротко (3–6 строк), что это могло быть и что ' +
  'проверить дальше. Не выдумывай позывные, частоты и факты, которых нет в данных. Отвечай по-русски.';

const AI_SYSTEM_JSON = 'Отвечай ТОЛЬКО одним JSON-объектом, без текста до и после, без markdown. ' +
  'Не выдумывай данные, которых нет во входных данных.';

aiEndpoint.value = localStorage.getItem('ai.endpoint') || AI_ENDPOINT_DEFAULT;
aiModel.value = localStorage.getItem('ai.model') || AI_MODEL_DEFAULT;

aiBtn.addEventListener('click', askAi);

async function askModel(user, systemText) {
  const endpoint = aiEndpoint.value.trim();
  const model = aiModel.value.trim();
  localStorage.setItem('ai.endpoint', endpoint);
  localStorage.setItem('ai.model', model);

  const system = (systemText || AI_SYSTEM_CHAT) + (/qwen3/i.test(model) ? ' /no_think' : '');

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 180000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 512,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ': ' + (await res.text()).slice(0, 200));
    const data = await res.json();
    if (data.choices && data.choices[0] && data.choices[0].message) {
      const m = data.choices[0].message;
      return (m.content && m.content.trim()) || (m.reasoning_content || '').trim() || '(пустой ответ)';
    }
    return JSON.stringify(data).slice(0, 500);
  } finally {
    clearTimeout(timer);
  }
}

function aiError(e) {
  const cors = e.name === 'TypeError' || /fetch/i.test(e.message);
  return 'AI: ' + (e.name === 'AbortError' ? 'таймаут' : e.message) +
    (cors ? '\n\nПохоже на CORS: с file:// origin = null. Открой страницу с localhost или разреши origin на сервере модели.' : '');
}

async function askAi() {
  if (!lastDecode) {
    aiOut.hidden = false;
    aiOut.textContent = 'сначала декодируй сигнал (WAV или LIVE)';
    return;
  }
  aiBtn.disabled = true;
  aiOut.hidden = false;
  aiOut.textContent = 'думаю…';

  const user = 'Декодер: ' + lastDecode.decoder + '\nПараметры: ' + lastDecode.meta +
    '\nТекст:\n' + String(lastDecode.text).slice(0, 4000);
  try {
    aiOut.textContent = await askModel(user, AI_SYSTEM_CHAT);
  } catch (e) {
    aiOut.textContent = aiError(e);
  } finally {
    aiBtn.disabled = false;
  }
}

/* ---------- agent observer ---------- */

let agentRunning = false;
let agentFreq = 0;
let agentStartKHz = 0;
let agentEndKHz = 0;
let agentDir = -1;
let agentStepKHz = 10;
let agentDwellSec = 5;
let agentListenedAt = null;
let agentHeard = '';
let agentVerdict = null;
let agentGeneration = 0;
const agentVisited = new Map();
const obsLines = [];

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

function obsLogLine(line) {
  obsLines.push(line);
  obsLog.hidden = false;
  obsLog.textContent = obsLines.join('\n');
  obsLog.scrollTop = obsLog.scrollHeight;
}

function obsTune(f) {
  try {
    sdrFrame.contentWindow.postMessage('tune ' + Number(f).toFixed(2), '*');
  } catch (e) { /* frame gone */ }
}

function agentStop(msg) {
  agentRunning = false;
  agentGeneration++;
  obsStartBtn.hidden = false;
  obsStopBtn.hidden = true;
  if (obsLines.length) obsSaveBtn.hidden = false;
  if (msg) obsLogLine('# ' + msg);
}

/* first complete JSON object anywhere in the reply, ignoring trailing prose */
const parseAction = UTIL.parseAction;

function spectrumLine() {
  if (!liveSpectrum) return 'спектр: нет данных';
  const top = liveSpectrum.peaks.map((p) => p.hz + 'Hz×' + p.rel).join(', ');
  return 'спектр: ' + top + ' · rms ' + liveSpectrum.rms.toFixed(3);
}

function directionWord() {
  return agentDir > 0 ? 'вверх' : 'вниз';
}

async function agentDecide(obs) {
  const step = agentDir > 0 ? 'выше' : 'ниже';
  const user = [
    'Ты автономный наблюдатель за КВ-диапазоном.',
    'Обход идёт от ' + agentStartKHz + ' к ' + agentEndKHz + ' кГц (' + directionWord() + ').',
    'Верни РОВНО один JSON-объект, без текста вокруг.',
    'Действия:',
    '  {"action":"tune","freq":<кГц в пределах обхода>}',
    '  {"action":"decoder","name":"cw"}',
    '  {"action":"wait","seconds":20}',
    '  {"action":"log","text":"..."}',
    '  {"action":"stop"}',
    'decoder: cw | rtty50 | rtty4545.',
    'Наблюдение: ' + JSON.stringify(obs),
    'После каждого tune звук слушается автоматически, отдельный wait для прослушивания не нужен.',
    'Если в спектре или тексте есть сигнал — выбери подходящий декодер и увеличь паузу; ' +
      'если тишина — tune ' + step + ' на 5–25 кГц.',
    'Если сигнал уже разобран, возвращайся к cw.',
    'Не возвращайся на частоты, где уже был, и не задерживайся на одной частоте больше двух шагов.',
  ].join('\n');
  const raw = await askModel(user, AI_SYSTEM_JSON);
  return { raw, action: parseAction(raw) };
}

/* latin and cyrillic single-letter filler both count as noise */
const meaningful = UTIL.meaningful;

async function agentJudge(text) {
  const user = 'Оцени расшифровку радиоперехвата (RTTY/CW) от автоматического декодера.\n' +
    'Текст:\n' + String(text).slice(-800) + '\n\n' +
    'Реши, есть ли осмысленный сигнал или это шум/мусор декодера.\n' +
    'Правила:\n' +
    '- ШУМ: почти только одиночные E и T, редкие случайные буквы, нет слов, цифр, позывных.\n' +
    '- СИГНАЛ: позывные (DL7NX, K0TE, DDH47), CQ/DE, цифры или кодовые группы, осмысленные слова.\n' +
    '- evidence: ТОЧНАЯ подстрока из текста выше, без изменений. Не выдумывай позывные.\n' +
    '- Если сомневаешься - signal:false.\n' +
    'Ответь одним JSON: ' +
    '{"signal":true|false,"kind":"cw|rtty|voice|noise|unknown","evidence":"точная цитата","why":"кратко"}';
  const raw = await askModel(user, AI_SYSTEM_JSON);
  const parsed = parseAction(raw) || {};

  let signal = parsed.signal === true;
  const evidence = String(parsed.evidence || '');

  if (signal) {
    /* the quote must really occur in the transcript: compare alphanumeric runs
       so spacing between letters and cyrillic text do not break the check */
    const haystack = String(text).toUpperCase().replace(/[^\p{L}\p{N}]/gu, '');
    const runs = evidence.toUpperCase().match(/[\p{L}\p{N}]{4,}/gu) || [];
    const hit = runs.some((r) => haystack.includes(r.replace(/[^\p{L}\p{N}]/gu, '')));
    if (!hit) signal = false;
  }

  return {
    signal,
    kind: String(parsed.kind || 'unknown'),
    why: String(parsed.why || raw || '').slice(0, 160),
  };
}

async function agentListen() {
  if (agentListenedAt === agentFreq) return;
  agentListenedAt = agentFreq;
  const gen = agentGeneration;

  const from = lastDecode ? lastDecode.text.length : 0;
  obsLogLine('… слушаю ' + agentDwellSec + ' с');
  await sleepMs(agentDwellSec * 1000);
  if (gen !== agentGeneration) return;

  const heard = lastDecode ? lastDecode.text.slice(from).trim() : '';
  let interesting = false;
  agentVerdict = null;

  if (heard) {
    try {
      agentVerdict = await agentJudge(heard);
      interesting = agentVerdict.signal === true;
      obsLogLine('оценка: ' + (interesting ? 'сигнал' : 'шум') + ' · ' + agentVerdict.kind + ' · ' + agentVerdict.why);
    } catch (e) {
      obsLogLine(aiError(e));
    }
  }
  if (gen !== agentGeneration) return;

  agentHeard = interesting ? heard : meaningful(heard);

  if (!interesting && liveBuffer && liveBufferFs) {
    /* CW heard only noise: try RTTY on the same audio */
    for (const id of ['rtty50', 'rtty4545']) {
      let r;
      try {
        r = DECODERS[id].run(liveBuffer, liveBufferFs);
      } catch (e) {
        continue;
      }
      const m = meaningful(r.text);
      if (m && r.looksLikeText && (r.ratio || 0) >= 0.9) {
        agentHeard = m;
        interesting = true;
        decoderSel.value = id;
        obsLogLine('RTTY (' + DECODERS[id].name + '): ' + m.slice(-400));
        break;
      }
    }
    if (!interesting) decoderSel.value = 'cw';
  }

  if (interesting) {
    obsLogLine('услышано: ' + agentHeard.slice(-500));
    const extra = Math.min(45, agentDwellSec * 3);
    obsLogLine('… сигнал есть, слушаю ещё ' + extra + ' с');
    const from2 = lastDecode ? lastDecode.text.length : 0;
    await sleepMs(extra * 1000);
    if (gen !== agentGeneration) return;
    const more = lastDecode ? lastDecode.text.slice(from2).trim() : '';
    if (more) {
      obsLogLine('ещё: ' + more.slice(-400));
      const merged = meaningful(agentHeard + ' ' + more);
      if (merged) agentHeard = merged;
    }
  } else if (heard) {
    obsLogLine('шум: ' + heard.slice(-200));
  }
}

/* returns false when the sweep is finished instead of parking on the edge */
function agentGoTo(f) {
  const low = Math.min(agentStartKHz, agentEndKHz);
  const high = Math.max(agentStartKHz, agentEndKHz);

  let target = f;
  if (!(target >= low && target <= high)) target = agentFreq + agentDir * agentStepKHz;

  let guard = 0;
  while (guard++ < 400) {
    const seen = agentVisited.get(Math.round(target)) || 0;
    if (seen === 0) break;
    if (seen >= 2 || !agentHeard) {
      target += agentDir * agentStepKHz;
      continue;
    }
    break;
  }

  if (target < low || target > high) return false;

  agentVisited.set(Math.round(target), (agentVisited.get(Math.round(target)) || 0) + 1);
  agentFreq = target;
  obsTune(target);
  return true;
}

async function agentLoop() {
  const gen = agentGeneration;

  while (agentRunning && gen === agentGeneration) {
    const past = agentDir < 0 ? agentFreq < agentEndKHz - 1e-9 : agentFreq > agentEndKHz + 1e-9;
    if (past) {
      agentStop('дошли до границы');
      return;
    }

    obsLogLine('--- ' + agentFreq.toFixed(1) + ' kHz · ' + current().name + ' ---');

    await agentListen();
    if (!agentRunning || gen !== agentGeneration) return;

    const obs = {
      freq_khz: Number(agentFreq.toFixed(1)),
      decoder: decoderSel.value,
      spectrum: liveSpectrum,
      heard_now: agentHeard.slice(-400),
      log_tail: obsLines.slice(-6),
    };

    obsLogLine(spectrumLine());

    let decision;
    try {
      decision = await agentDecide(obs);
    } catch (e) {
      obsLogLine(aiError(e));
      agentStop('остановлено: ошибка AI');
      return;
    }
    if (!agentRunning || gen !== agentGeneration) return;

    const act = decision.action;
    obsLogLine('AI: ' + String(decision.raw || '').replace(/\s+/g, ' ').trim().slice(0, 260));

    if (!act || !act.action) {
      if (!agentGoTo(agentFreq + agentDir * agentStepKHz)) { agentStop('дошли до границы'); return; }
      continue;
    }

    switch (act.action) {
      case 'tune': {
        const f = Number(act.freq);
        const next = Number.isFinite(f) ? f : agentFreq + agentDir * agentStepKHz;
        if (!agentGoTo(next)) { agentStop('дошли до границы'); return; }
        break;
      }
      case 'decoder': {
        const name = String(act.name || '');
        if (DECODERS[name]) decoderSel.value = name;
        break;
      }
      case 'wait': {
        const secs = Math.min(60, Math.max(5, Number(act.seconds) || agentDwellSec));
        const from = lastDecode ? lastDecode.text.length : 0;
        obsLogLine('… жду ' + secs + ' с');
        await sleepMs(secs * 1000);
        if (gen !== agentGeneration) return;
        const heard = lastDecode ? lastDecode.text.slice(from).trim() : '';
        if (heard) obsLogLine('услышано: ' + heard.slice(-500));
        break;
      }
      case 'log':
        obsLogLine('note: ' + String(act.text || '').slice(0, 300));
        break;
      case 'stop':
        agentStop('модель завершила обход');
        return;
      default:
        if (!agentGoTo(agentFreq + agentDir * agentStepKHz)) { agentStop('дошли до границы'); return; }
    }
  }
}

async function agentStart() {
  if (agentRunning) return;

  const start = parseFloat(obsStart.value);
  const end = parseFloat(obsEnd.value);
  const step = parseFloat(obsStep.value);
  const dwell = parseFloat(obsDwell.value);

  if (![start, end, step, dwell].every(Number.isFinite) || step <= 0 || dwell < 3 || end === start) {
    obsLogLine('проверь параметры: от и до различаются, шаг > 0, пауза >= 3');
    return;
  }

  if (!liveDecoder) {
    if (tapAvailable()) startLiveFromTap();
    else {
      await startLiveCapture();
      if (!liveDecoder) {
        obsLogLine('нужен LIVE: разреши «поделиться звуком вкладки»');
        return;
      }
    }
  }

  agentFreq = start;
  agentStartKHz = start;
  agentEndKHz = end;
  agentDir = end >= start ? 1 : -1;
  agentStepKHz = step;
  agentDwellSec = dwell;
  agentListenedAt = null;
  agentHeard = '';
  agentVisited.clear();
  agentRunning = true;
  agentGeneration++;
  obsStartBtn.hidden = true;
  obsStopBtn.hidden = false;
  obsLogLine('# агент ' + start + ' → ' + end + ' кГц, шаг ' + step + ', пауза ' + dwell + ' с, ' + aiModel.value);
  obsTune(agentFreq);
  agentLoop();
}

obsStartBtn.addEventListener('click', agentStart);
obsStopBtn.addEventListener('click', () => agentStop('остановлено'));
obsSaveBtn.addEventListener('click', () => {
  const blob = new Blob([obsLines.join('\n')], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'observer-log.txt';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

/* ---------- speech (relay /asr -> whisper.cpp) ---------- */

const speechBtn = document.getElementById('speechBtn');

let asrChunks = [];
let asrLen = 0;
let asrRate = 0;
let asrRunning = false;
let asrBusy = false;
let asrLast = '';
let asrTimer = null;

/* rolling receiver audio; independent of the decoder and of the ♪ gain */
window.addEventListener('message', (e) => {
  const d = e.data;
  if (!d || d.type !== 'sdr-pcm' || !Array.isArray(d.samples)) return;
  if (!fromReceiver(e)) return;
  asrRate = d.rate;
  const chunk = Float32Array.from(d.samples);
  asrChunks.push(chunk);
  asrLen += chunk.length;
  const max = Math.round(asrRate * 20);
  while (asrLen > max && asrChunks.length > 1) {
    asrLen -= asrChunks.shift().length;
  }
});

function asrTake(seconds) {
  const need = Math.round(seconds * asrRate);
  const outBuf = new Float32Array(Math.min(need, asrLen));
  let o = outBuf.length;
  for (let i = asrChunks.length - 1; i >= 0 && o > 0; i--) {
    const c = asrChunks[i];
    const take = Math.min(c.length, o);
    o -= take;
    outBuf.set(c.subarray(c.length - take), o);
  }
  return outBuf;
}

function encodeWav(samples, rate) {
  const n = samples.length;
  const ab = new ArrayBuffer(44 + n * 2);
  const dv = new DataView(ab);
  const wr = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  wr(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); wr(8, 'WAVE');
  wr(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  wr(36, 'data'); dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 32767, true);
  return new Blob([ab], { type: 'audio/wav' });
}

function asrRms(a) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * a[i];
  return Math.sqrt(s / (a.length || 1));
}

function speechLine(text) {
  if (!speechOut) return;
  speechOut.hidden = false;
  speechOut.textContent += (speechOut.textContent ? '\n' : '') + text;
  speechOut.scrollTop = speechOut.scrollHeight;
}

async function asrOnce() {
  if (!asrLen || asrBusy || !asrRunning) return;
  const buf = asrTake(12);
  if (asrRms(buf) < 0.005) return;

  asrBusy = true;
  try {
    const res = await fetch('/asr', { method: 'POST', body: encodeWav(buf, asrRate) });
    if (!res.ok) throw new Error('HTTP ' + res.status + ': ' + (await res.text()).slice(0, 120));
    const data = await res.json();
    const text = (data.text || '').trim();
    const conf = data.langProb == null ? 1 : data.langProb;
    const letters = text.replace(/[^\p{L}\p{N}]/gu, '').length;
    if (text && letters >= 2 && text !== asrLast && conf >= 0.6) {
      asrLast = text;
      speechLine('[' + (data.language || '?') + ' ' + conf.toFixed(2) + '] ' + text);
    }
  } catch (e) {
    speechLine('ASR: ' + e.message);
    speechStop();
  } finally {
    asrBusy = false;
  }
}

function speechLoop() {
  if (!asrRunning) return;
  asrOnce();
  asrTimer = setTimeout(speechLoop, 10000);
}

function speechStop() {
  asrRunning = false;
  clearTimeout(asrTimer);
  speechBtn.textContent = 'SPEECH';
}

speechBtn.addEventListener('click', () => {
  if (asrRunning) {
    speechStop();
    return;
  }
  asrRunning = true;
  asrLast = '';
  speechBtn.textContent = 'STOP SPEECH';
  if (speechOut) speechOut.hidden = false;
  speechLoop();
});

/* ---------- receiver audio ---------- */

const sdrSoundBtn = document.getElementById('sdrSoundBtn');
let sdrSoundOn = true;

function sendSdrAudio() {
  try {
    sdrFrame.contentWindow.postMessage({ type: 'sdr-audio', on: sdrSoundOn }, '*');
  } catch (e) { /* no sdr */ }
}

sdrSoundBtn.addEventListener('click', () => setSound(!sdrSoundOn));

const muteBtn = document.getElementById('muteBtn');

function setSound(on) {
  sdrSoundOn = on;
  sdrSoundBtn.classList.toggle('off', !on);
  if (muteBtn) {
    muteBtn.textContent = on ? 'SOUND' : 'MUTE';
    muteBtn.classList.toggle('off', !on);
  }
  if (source === 'kiwi' && window.IQ) IQ.setMute(!on);
  else sendSdrAudio();
}

if (muteBtn) {
  muteBtn.addEventListener('click', () => setSound(!sdrSoundOn));
  muteBtn.textContent = sdrSoundOn ? 'SOUND' : 'MUTE';
}

let tappedStartButton = false;
let wfStarted = false;

/* browsers keep the receiver's AudioContext suspended until a gesture; the
   first click or key resumes it. The user's own mute choice is preserved. */
function unlockSdrAudio() {
  try {
    const w = sdrFrame.contentWindow;
    if (!w || !w.document) return;
    const doc = w.document;

    if (doc.ct && doc.ct.state === 'suspended') doc.ct.resume();

    if (w.soundapplet) {
      w.soundapplet.audioresume();
      w.soundapplet.mute(sdrSoundOn ? 0 : 1);
    }

    if (!tappedStartButton) {
      const startBtn = [...doc.querySelectorAll('input[type=button], button')]
        .find((b) => /start audio/i.test(b.value || b.textContent || ''));
      if (startBtn) {
        startBtn.click();
        tappedStartButton = true;
      }
    }

    sendSdrAudio();
  } catch (e) { /* cross-origin or no sdr */ }
}

document.addEventListener('pointerdown', unlockSdrAudio, true);
document.addEventListener('keydown', unlockSdrAudio, true);

/* the receiver page is tall; the waterfall sits near the bottom, so provide a
   jump that also works after the user scrolls away */
const wfJumpBtn = document.getElementById('wfJumpBtn');

function jumpToWaterfall() {
  try {
    if (pipBody.hidden) setReceiverVisible(true);
    const w = sdrFrame.contentWindow;
    const doc = w && w.document;
    if (!doc) return;
    const c = doc.getElementById('wf1canvas0');
    if (!c) return;
    const top = c.getBoundingClientRect().top + w.scrollY;
    w.scrollTo(0, Math.max(0, top - 60));
  } catch (e) { /* no receiver */ }
}

wfJumpBtn.addEventListener('click', jumpToWaterfall);

/* one automatic jump when the receiver canvas appears */
let autoJumped = false;
function autoJump() {
  if (autoJumped) return;
  try {
    const w = sdrFrame.contentWindow;
    const doc = w && w.document;
    if (!doc || !doc.getElementById('wf1canvas0')) return;
    autoJumped = true;
    jumpToWaterfall();
  } catch (e) { /* no receiver */ }
}

/* ---------- receiver status ---------- */

const sdrStatusEl = document.getElementById('sdrStatus');

function updateSdrStatus() {
  autoJump();
  try {
    const w = sdrFrame.contentWindow;
    const doc = w && w.document;
    const ctx = doc && doc.ct ? doc.ct.state : '?';
    const wsId = w && w.soundapplet ? w.soundapplet.getid() : '?';
    const muteEl = doc && doc.getElementById('mutecheckbox');
    const muted = muteEl ? (muteEl.checked ? 'mute' : 'sound') : '?';
    const tap = w && w.__sdrTap;
    const want = sdrSoundOn ? 1 : 0;
    if (tap && tap.silent.gain.value !== want) sendSdrAudio();
    sdrStatusEl.textContent = 'audio ' + ctx + ' · ws ' + wsId + ' · ' + muted +
      (tap ? ' · tap ' + tap.silent.gain.value : '');

    if (!wfStarted && window.WF) {
      wfStarted = true;
      WF.start();
    }
  } catch (e) {
    sdrStatusEl.textContent = 'audio: нет доступа';
  }
}

setInterval(updateSdrStatus, 1000);
updateSdrStatus();

/* ---------- source: WebSDR or KiwiSDR ---------- */

const srcWebsdr = document.getElementById('srcWebsdr');
const srcKiwi = document.getElementById('srcKiwi');
const wfPanel = document.getElementById('wfPanel');
const iqPanel = document.getElementById('iqPanel');
const iqConnect = document.getElementById('iqConnect');

let source = 'websdr';

function setSource(next, force) {
  if (next === source && !force) return;
  source = next;
  srcWebsdr.classList.toggle('active', source === 'websdr');
  srcKiwi.classList.toggle('active', source === 'kiwi');
  iqPanel.hidden = source !== 'kiwi';
  stopLive();

  const hostEl = document.getElementById('iqHost');
  const parts = hostEl && hostEl.value ? hostEl.value.trim().split(':') : [];
  const kiwi = { host: parts[0] || 'kiwisdr.serveftp.com', port: Number(parts[1]) || 8073 };

  if (source === 'kiwi') {
    try { sdrFrame.contentWindow.postMessage({ type: 'sdr-audio', on: false }, '*'); } catch (e) { /* ignore */ }
    if (window.IQ) {
      IQ.setMute(!sdrSoundOn);
      IQ.start();
    }
    if (window.WF) WF.setSource('kiwi', kiwi, force);
    decMeta.textContent = 'KIWI · IQ 12 кГц';
  } else {
    if (window.IQ) IQ.stop();
    if (window.WF) WF.setSource('websdr');
    sendSdrAudio();
    decMeta.textContent = 'WAV или LIVE';
  }
}

srcWebsdr.addEventListener('click', () => setSource('websdr'));
srcKiwi.addEventListener('click', () => setSource('kiwi'));
if (iqConnect) {
  iqConnect.addEventListener('click', () => {
    if (!window.IQ) return;
    IQ.setMute(!sdrSoundOn);
    IQ.start();
    if (window.WF) {
      const hostEl = document.getElementById('iqHost');
      const parts = hostEl && hostEl.value ? hostEl.value.trim().split(':') : [];
      WF.setSource('kiwi', { host: parts[0] || 'kiwisdr.serveftp.com', port: Number(parts[1]) || 8073 }, true);
    }
  });
}

/* IQ audio is demodulated locally; the same samples feed the live decoder */
window.addEventListener('kiwi-audio', (e) => {
  if (liveMode === 'iq' && tapLive && liveDecoder) liveDecoder.feed(e.detail);
});
