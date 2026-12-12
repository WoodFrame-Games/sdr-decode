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

/* ---------- WAV input ---------- */

async function handleFile(file) {
  if (!file) return;
  decMeta.textContent = 'читаю ' + file.name + '…';
  try {
    const buf = await file.arrayBuffer();
    const { fs, samples } = CW.parseWav(buf);
    const res = current().run(samples, fs);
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
