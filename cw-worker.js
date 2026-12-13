'use strict';

/* Decoding worker: keeps the UI responsive on long recordings. */

importScripts('/cw.js', '/rtty.js');

function runCw(samples, fs, params) {
  const opts = {};
  if (params.unitMs) opts.unitMs = params.unitMs;
  if (params.bw) opts.bw = params.bw;

  const r = CW.decode(samples, fs, params.tone || undefined, params.alphabet || 'lat', opts);
  return {
    text: r.text,
    looksLikeText: r.looksLikeText,
    meta: 'тон ' + Math.round(r.tone) + ' Гц · точка ' + Math.round(r.unitMs) +
      ' мс · ~' + Math.round(1200 / Math.max(1, r.unitMs)) + ' wpm · полоса ' +
      r.bw + ' Гц · кач. ' + r.quality.toFixed(2) + ' · ' +
      ((params.alphabet || 'lat') === 'ru' ? 'RU' : 'LAT'),
  };
}

function runRtty(samples, fs, baud, params) {
  const shifts = params.shift ? [params.shift] : undefined;
  const r = RTTY.decode(samples, fs, baud, shifts);
  return {
    text: r.text,
    meta: baud + ' бод · центр ' + Math.round(r.center) + ' Гц · сдвиг ' +
      Math.round(r.shift) + ' Гц · ' + r.chars + ' симв.',
  };
}

onmessage = (e) => {
  const { id, decoder, params, fs, samples } = e.data || {};
  try {
    let result;
    if (decoder === 'cw') result = runCw(samples, fs, params || {});
    else if (decoder === 'rtty50') result = runRtty(samples, fs, 50, params || {});
    else if (decoder === 'rtty4545') result = runRtty(samples, fs, 45.45, params || {});
    else throw new Error('unknown decoder: ' + decoder);

    result.text = result.text || '';
    postMessage({ id, result });
  } catch (err) {
    postMessage({ id, error: err.message });
  }
};
