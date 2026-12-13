'use strict';

/* Decoder panel: WAV files or live tab audio -> text. */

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

/* served by the relay? then the receiver page comes through /sdr/ and our
   audio tap (tap.js) is injected into it. Otherwise embed the site directly. */
const RELAY_MODE = location.protocol === 'http:' || location.protocol === 'https:';
const PAGE_ORIGIN = location.protocol === 'file:' ? 'null' : location.origin;
sdrFrame.src = (RELAY_MODE ? '/sdr/' : 'http://websdr.ewi.utwente.nl:8901/') +
  '?messageorigin=' + PAGE_ORIGIN;

let lastDecode = null;
let liveSpectrum = null;
let liveBuffer = null;
let liveBufferFs = 0;

/* ---------- WAV input ---------- */

async function handleFile(file) {
  if (!file) return;
  decMeta.textContent = 'читаю ' + file.name + '…';
  try {
    const buf = await file.arrayBuffer();
    const { fs, samples } = CW.parseWav(buf);
    const res = current().run(samples, fs);
    lastDecode = { text: res.text, meta: res.meta, decoder: current().name };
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

/* ---------- live tab audio ---------- */

let liveCtx = null;
let liveStream = null;
let liveProc = null;
let liveSrc = null;
let liveDecoder = null;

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

function makeLive(fs, runFn, onText) {
  const maxLen = Math.round(fs * 10);
  const step = Math.round(fs * 3);
  const buf = new Float32Array(maxLen);
  let len = 0;
  let since = 0;
  let committed = '';

  function merge(done, next) {
    const max = Math.min(done.length, next.length);
    for (let k = max; k > 0; k--) {
      if (done.endsWith(next.slice(0, k))) return done + next.slice(k);
    }
    return done + next;
  }

  function run() {
    liveSpectrum = spectrumSummary(buf.subarray(0, len), fs);
    liveBuffer = buf.slice(0, len);
    liveBufferFs = fs;
    const res = runFn(buf.subarray(0, len), fs);
    if (!res.text) return;
    const merged = merge(committed, res.text);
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

  return { feed, flush: run };
}

async function startLive() {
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
    liveDecoder = makeLive(liveCtx.sampleRate, (s, fs) => current().run(s, fs), (text) => {
      out.textContent = text;
      lastDecode = { text, meta: 'LIVE · ' + current().name, decoder: current().name };
    });
    liveProc.onaudioprocess = (e) => liveDecoder.feed(e.inputBuffer.getChannelData(0));
    liveSrc.connect(liveProc);
    liveProc.connect(liveCtx.destination);

    const video = stream.getVideoTracks()[0];
    if (video) video.addEventListener('ended', stopLive);

    liveBtn.hidden = true;
    liveStop.hidden = false;
    decMeta.textContent = 'LIVE · ' + current().name + ' · декод раз в 3 с';
  } catch (e) {
    decMeta.textContent = 'LIVE: ' + e.message;
  } finally {
    liveBtn.disabled = false;
  }
}

function stopLive() {
  try { if (liveProc) liveProc.disconnect(); } catch (e) { /* ignore */ }
  try { if (liveSrc) liveSrc.disconnect(); } catch (e) { /* ignore */ }
  if (liveCtx) liveCtx.close().catch(() => {});
  if (liveStream) liveStream.getTracks().forEach((t) => t.stop());
  liveCtx = liveStream = liveProc = liveSrc = liveDecoder = null;
  liveBtn.hidden = false;
  liveStop.hidden = true;
  decMeta.textContent = 'LIVE остановлен';
}

liveBtn.addEventListener('click', startLive);
liveStop.addEventListener('click', stopLive);

clearBtn.addEventListener('click', () => {
  out.textContent = '';
  decMeta.textContent = 'WAV или LIVE';
});

decToggle.addEventListener('click', () => {
  const closed = decBody.hidden;
  decBody.hidden = !closed;
  decArrow.textContent = closed ? '▾' : '▸';
});

/* ---------- receiver window ---------- */

const pipBody = document.getElementById('pipBody');
const pipToggle = document.getElementById('pipToggle');

pipToggle.addEventListener('click', () => {
  const hidden = pipBody.hidden;
  pipBody.hidden = !hidden;
  pipToggle.textContent = hidden ? '−' : '+';
});

/* ---------- AI observer ---------- */

const aiBtn = document.getElementById('aiBtn');
const aiOut = document.getElementById('aiOut');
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
const AI_SYSTEM = 'Ты радионаблюдатель-эксперт по КВ-связи. Тебе дают результат автоматической ' +
  'расшифровки записи и параметры сигнала. Объясни коротко (3–6 строк), что это могло быть и что ' +
  'проверить дальше. Не выдумывай позывные, частоты и факты, которых нет в данных. Отвечай по-русски, без воды.';

aiEndpoint.value = localStorage.getItem('ai.endpoint') || AI_ENDPOINT_DEFAULT;
aiModel.value = localStorage.getItem('ai.model') || AI_MODEL_DEFAULT;

aiBtn.addEventListener('click', askAi);

async function askModel(user) {
  const endpoint = aiEndpoint.value.trim();
  const model = aiModel.value.trim();
  localStorage.setItem('ai.endpoint', endpoint);
  localStorage.setItem('ai.model', model);

  const system = AI_SYSTEM + (/qwen3/i.test(model) ? ' /no_think' : '');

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
    aiOut.textContent = await askModel(user);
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
    document.getElementById('sdr').contentWindow.postMessage('tune ' + Number(f).toFixed(2), '*');
  } catch (e) { /* frame gone */ }
}

function agentStop(msg) {
  agentRunning = false;
  obsStartBtn.hidden = false;
  obsStopBtn.hidden = true;
  if (obsLines.length) obsSaveBtn.hidden = false;
  if (msg) obsLogLine('# ' + msg);
}

function parseAction(raw) {
  if (!raw) return null;
  const m = String(raw).match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch (e) {
    return null;
  }
}

function spectrumLine() {
  if (!liveSpectrum) return 'спектр: нет данных';
  const top = liveSpectrum.peaks.map((p) => p.hz + 'Hz×' + p.rel).join(', ');
  return 'спектр: ' + top + ' · rms ' + liveSpectrum.rms.toFixed(3);
}

async function agentDecide(obs) {
  const user = [
    'Ты автономный наблюдатель за КВ-диапазоном, обход идёт от ' + agentStartKHz + ' к ' + agentEndKHz +
      ' кГц (' + (agentDir > 0 ? 'вверх' : 'вниз') + ').',
    'На каждом шаге верни РОВНО один JSON-объект, без текста вокруг.',
    'Действия:',
    '  {"action":"tune","freq":<кГц в пределах обхода>}',
    '  {"action":"decoder","name":"cw"}',
    '  {"action":"wait","seconds":20}',
    '  {"action":"log","text":"..."}',
    '  {"action":"stop"}',
    'decoder: cw | rtty50 | rtty4545.',
    'Наблюдение: ' + JSON.stringify(obs),
    'После каждого tune ты автоматически слушаешь частоту, не нужно просить wait только ради прослушивания.',
    'Если в спектре или тексте есть сигнал — попробуй подходящий декодер и увеличь паузу; если тишина — tune ниже на 5–25 кГц.',
    'Не возвращайся на частоты, где уже был, и не задерживайся на одной частоте больше двух шагов.',
  ].join('\n');
  const raw = await askModel(user);
  return { raw, action: parseAction(raw) };
}

function meaningful(text) {
  const t = String(text).replace(/[\s\/]/g, '');
  if (t.length < 3) return '';
  let et = 0;
  for (const ch of t) if (ch === 'E' || ch === 'T') et++;
  if (et / t.length > 0.7) return '';
  return String(text).trim();
}

async function agentJudge(text) {
  const user = 'Ты оцениваешь расшифровку радиоперехвата (RTTY/CW), полученную автоматическим декодером.\n' +
    'Текст:\n' + String(text).slice(-800) + '\n\n' +
    'Реши, есть ли в этом осмысленный сигнал или это шум/мусор декодера.\n' +
    'Правила:\n' +
    '- ШУМ: почти только одиночные E и T, редкие случайные буквы, нет слов, цифр, позывных.\n' +
    '- СИГНАЛ: есть позывные (вида DL7NX, K0TE, DDH47), CQ/DE, цифры или кодовые группы, осмысленные слова.\n' +
    '- evidence обязан быть ТОЧНОЙ подстрокой из текста выше. Не выдумывай позывные.\n' +
    '- Если сомневаешься - signal:false.\n' +
    'Ответь РОВНО одним JSON без текста вокруг: ' +
    '{"signal":true|false,"kind":"cw|rtty|voice|noise|unknown","evidence":"точная цитата","why":"кратко по-русски"}';
  const raw = await askModel(user);
  const parsed = parseAction(raw) || {};
  let signal = parsed.signal === true;
  const evidence = String(parsed.evidence || '');
  if (signal && evidence) {
    const tokens = evidence.toUpperCase().match(/[A-Z0-9]{4,}/g) || [];
    const found = tokens.some((t) => String(text).toUpperCase().includes(t));
    if (!found) signal = false;
  } else if (signal && !evidence) {
    signal = false;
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

  const from = lastDecode ? lastDecode.text.length : 0;
  obsLogLine('… слушаю ' + agentDwellSec + ' с');
  await sleepMs(agentDwellSec * 1000);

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

  agentHeard = interesting ? heard : meaningful(heard);

  if (!interesting && liveBuffer && liveBufferFs) {
    /* CW was just noise: try the RTTY decoders on the same audio */
    for (const id of ['rtty50', 'rtty4545']) {
      let r;
      try {
        r = DECODERS[id].run(liveBuffer, liveBufferFs);
      } catch (e) {
        continue;
      }
      const m = meaningful(r.text);
      if (m && (r.ratio || 0) >= 0.9) {
        agentHeard = m;
        interesting = true;
        decoderSel.value = id;
        obsLogLine('RTTY (' + DECODERS[id].name + '): ' + m.slice(-400));
        break;
      }
    }
  }

  if (interesting) {
    obsLogLine('услышано: ' + agentHeard.slice(-500));
    const extra = Math.min(45, agentDwellSec * 3);
    obsLogLine('… сигнал есть, слушаю ещё ' + extra + ' с');
    const from2 = lastDecode ? lastDecode.text.length : 0;
    await sleepMs(extra * 1000);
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

function agentGoTo(f) {
  const low = Math.min(agentStartKHz, agentEndKHz);
  const high = Math.max(agentStartKHz, agentEndKHz);
  let target = f;
  if (!(target >= low && target <= high)) target = agentFreq + agentDir * agentStepKHz;

  let guard = 0;
  while (guard++ < 200) {
    const seen = agentVisited.get(Math.round(target)) || 0;
    if (seen === 0) break;
    if (seen >= 2 || !agentHeard) {
      target += agentDir * agentStepKHz;
      continue;
    }
    break;
  }

  target = Math.min(high, Math.max(low, target));
  agentVisited.set(Math.round(target), (agentVisited.get(Math.round(target)) || 0) + 1);
  agentFreq = target;
  obsTune(target);
}

async function agentLoop() {
  while (agentRunning) {
    const past = agentDir < 0 ? agentFreq < agentEndKHz - 1e-9 : agentFreq > agentEndKHz + 1e-9;
    if (past) {
      agentStop('дошли до границы');
      return;
    }

    obsLogLine('--- ' + agentFreq.toFixed(1) + ' kHz · ' + current().name + ' ---');

    await agentListen();
    if (!agentRunning) return;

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

    const act = decision.action;
    obsLogLine('AI: ' + String(decision.raw || '').replace(/\s+/g, ' ').trim().slice(0, 260));

    if (!act || !act.action) {
      agentGoTo(agentFreq + agentDir * agentStepKHz);
      continue;
    }

    switch (act.action) {
      case 'tune': {
        const f = Number(act.freq);
        agentGoTo(Number.isFinite(f) ? f : agentFreq + agentDir * agentStepKHz);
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
        agentGoTo(agentFreq + agentDir * agentStepKHz);
    }
  }
}

async function agentStart() {
  const start = parseFloat(obsStart.value);
  const end = parseFloat(obsEnd.value);
  const step = parseFloat(obsStep.value);
  const dwell = parseFloat(obsDwell.value);

  if (![start, end, step, dwell].every(Number.isFinite) || step <= 0 || dwell < 3 || end === start) {
    obsLogLine('проверь параметры: от и до различаются, шаг > 0, пауза >= 3');
    return;
  }
  if (!liveDecoder) {
    await startLive();
    if (!liveDecoder) {
      obsLogLine('нужен LIVE-захват: разреши «поделиться звуком вкладки»');
      return;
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

/* ---------- continuous speech (relay /asr -> whisper.cpp) ---------- */

const speechBtn = document.getElementById('speechBtn');

let asrChunks = [];
let asrLen = 0;
let asrRate = 0;
let asrRunning = false;
let asrBusy = false;
let asrLast = '';
let asrTimer = null;

/* rolling receiver audio for speech; starts no decoder */
window.addEventListener('message', (e) => {
  const d = e.data;
  if (!d || d.type !== 'sdr-pcm' || !Array.isArray(d.samples)) return;
  asrRate = d.rate;
  const chunk = Float32Array.from(d.samples);
  asrChunks.push(chunk);
  asrLen += chunk.length;
  const max = Math.round(asrRate * 15);
  while (asrLen > max && asrChunks.length > 1) {
    asrLen -= asrChunks.shift().length;
  }
});

function asrTake(seconds) {
  const need = Math.round(seconds * asrRate);
  const out = new Float32Array(Math.min(need, asrLen));
  let o = out.length;
  for (let i = asrChunks.length - 1; i >= 0 && o > 0; i--) {
    const c = asrChunks[i];
    const take = Math.min(c.length, o);
    o -= take;
    out.set(c.subarray(c.length - take), o);
  }
  return out;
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

async function asrOnce() {
  if (!asrLen || asrBusy || !asrRunning) return;
  const buf = asrTake(10);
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
      aiOut.hidden = false;
      aiOut.textContent += (aiOut.textContent ? '\n' : '') +
        '[' + (data.language || '?') + ' ' + conf.toFixed(2) + '] ' + text;
      aiOut.scrollTop = aiOut.scrollHeight;
    }
  } catch (e) {
    aiOut.hidden = false;
    aiOut.textContent += '\nASR: ' + e.message;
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
  aiOut.hidden = false;
  speechLoop();
});

/* ---------- audio unlock ---------- */

/* browsers keep the receiver's AudioContext suspended until a user gesture;
   the first click or key anywhere on our page resumes it. */
function unlockSdrAudio() {
  try {
    const w = sdrFrame.contentWindow;
    if (!w || !w.document) return;
    const doc = w.document;

    if (doc.ct && doc.ct.state === 'suspended') doc.ct.resume();
    if (w.soundapplet) {
      w.soundapplet.mute(0);
      w.soundapplet.audioresume();
    }

    /* also press their own controls, in case audio was never started */
    const startBtn = [...doc.querySelectorAll('input[type=button], button')]
      .find((b) => /start audio/i.test(b.value || b.textContent || ''));
    if (startBtn) startBtn.click();

    const mute = doc.getElementById('mutecheckbox');
    if (mute && mute.checked) mute.click();

    const vol = doc.getElementById('volumecontrol2');
    if (vol && Number(vol.value) <= -20) {
      vol.value = '0';
      vol.dispatchEvent(new Event('input'));
      vol.dispatchEvent(new Event('change'));
    }

    sendSdrAudio();
  } catch (e) { /* cross-origin or no sdr */ }
}

document.addEventListener('pointerdown', unlockSdrAudio, true);
document.addEventListener('keydown', unlockSdrAudio, true);

/* ---------- receiver sound switch ---------- */

const sdrSoundBtn = document.getElementById('sdrSoundBtn');
let sdrSoundOn = true;

function sendSdrAudio() {
  try {
    sdrFrame.contentWindow.postMessage({ type: 'sdr-audio', on: sdrSoundOn }, '*');
  } catch (e) { /* no sdr */ }
}

sdrSoundBtn.addEventListener('click', () => {
  sdrSoundOn = !sdrSoundOn;
  sdrSoundBtn.classList.toggle('off', !sdrSoundOn);
  sendSdrAudio();
});

/* ---------- receiver status ---------- */

const sdrStatusEl = document.getElementById('sdrStatus');

function updateSdrStatus() {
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
  } catch (e) {
    sdrStatusEl.textContent = 'audio: нет доступа';
  }
}

setInterval(updateSdrStatus, 1000);
