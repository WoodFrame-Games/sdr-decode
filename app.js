'use strict';

/* Decoder panel: WAV files or live tab audio -> text. */

const decoderSel = document.getElementById('decoderSel');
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
  const r = RTTY.decode(samples, fs, baud);
  return {
    text: r.text,
    meta: baud + ' бод · центр ' + Math.round(r.center) + ' Гц · сдвиг ' +
      Math.round(r.shift) + ' Гц · ' + r.chars + ' симв.',
  };
}

const DECODERS = {
  cw: {
    name: 'CW',
    run: (samples, fs) => {
      const r = CW.decode(samples, fs);
      return {
        text: r.text,
        meta: 'тон ' + Math.round(r.tone) + ' Гц · точка ' + Math.round(r.unitMs) +
          ' мс · ~' + Math.round(1200 / Math.max(1, r.unitMs)) + ' wpm',
      };
    },
  },
  rtty50: { name: 'RTTY 50', run: (s, fs) => rttyRun(s, fs, 50) },
  rtty4545: { name: 'RTTY 45.45', run: (s, fs) => rttyRun(s, fs, 45.45) },
};

const current = () => DECODERS[decoderSel.value] || DECODERS.cw;

let lastDecode = null;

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

/* let the receiver accept tuning commands from this page */
document.getElementById('sdr').src = 'http://websdr.ewi.utwente.nl:8901/?messageorigin=' +
  (location.protocol === 'file:' ? 'null' : location.origin);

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

/* ---------- frequency scan ---------- */

let obsRunning = false;
let obsTimer = null;
let obsFreq = 0;
let obsEndKHz = 0;
let obsStepKHz = 5;
let obsDwellSec = 15;
const obsLines = [];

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

function obsStop(msg) {
  obsRunning = false;
  clearTimeout(obsTimer);
  obsStartBtn.hidden = false;
  obsStopBtn.hidden = true;
  if (obsLines.length) obsSaveBtn.hidden = false;
  if (msg) obsLogLine('# ' + msg);
}

async function obsNext() {
  if (!obsRunning) return;
  if (obsFreq > obsEndKHz + 1e-9) {
    obsStop('скан завершён');
    return;
  }

  const f = obsFreq;
  obsTune(f);
  obsLogLine('--- ' + f.toFixed(1) + ' kHz ---');
  const from = lastDecode ? lastDecode.text.length : 0;

  obsTimer = setTimeout(async () => {
    if (!obsRunning) return;
    const heard = lastDecode ? lastDecode.text.slice(from).trim() : '';

    if (heard) {
      obsLogLine('услышано: ' + heard.slice(-600));
      try {
        const ans = await askModel('Частота ' + f.toFixed(2) + ' кГц, USB. Декодер ' + current().name +
          ' за ' + obsDwellSec + ' секунд услышал:\n' + heard.slice(-2000) +
          '\n\nПроанализируй коротко: что это могло быть и что проверить?');
        obsLogLine('AI: ' + ans);
      } catch (e) {
        obsLogLine(aiError(e));
        obsStop('остановлено: ошибка AI');
        return;
      }
    } else {
      obsLogLine('тишина');
    }

    obsFreq += obsStepKHz;
    obsNext();
  }, obsDwellSec * 1000);
}

async function obsStartScan() {
  const start = parseFloat(obsStart.value);
  const end = parseFloat(obsEnd.value);
  const step = parseFloat(obsStep.value);
  const dwell = parseFloat(obsDwell.value);

  if (![start, end, step, dwell].every(Number.isFinite) || step <= 0 || dwell < 3 || end < start) {
    obsLogLine('проверь параметры скана');
    return;
  }
  if (!liveDecoder) {
    await startLive();
    if (!liveDecoder) {
      obsLogLine('нужен LIVE-захват: разреши «поделиться звуком вкладки»');
      return;
    }
  }

  obsFreq = start;
  obsEndKHz = end;
  obsStepKHz = step;
  obsDwellSec = dwell;
  obsRunning = true;
  obsStartBtn.hidden = true;
  obsStopBtn.hidden = false;
  obsLogLine('# скан ' + start + '–' + end + ' кГц, шаг ' + step + ', ' + dwell + ' с, модель ' + aiModel.value);
  obsNext();
}

obsStartBtn.addEventListener('click', obsStartScan);
obsStopBtn.addEventListener('click', () => obsStop('остановлено'));
obsSaveBtn.addEventListener('click', () => {
  const blob = new Blob([obsLines.join('\n')], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'observer-log.txt';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
