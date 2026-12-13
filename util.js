'use strict';

/* Small helpers shared by the page and the tests. */

(function (root) {

  /* first complete JSON object anywhere in a reply, ignoring prose around it
     and tolerating several objects in one answer */
  function parseAction(raw) {
    if (!raw) return null;
    const s = String(raw);
    for (let start = s.indexOf('{'); start >= 0; start = s.indexOf('{', start + 1)) {
      let depth = 0;
      let inStr = false;
      let esc = false;
      for (let i = start; i < s.length; i++) {
        const ch = s[i];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            try {
              const obj = JSON.parse(s.slice(start, i + 1));
              if (obj && typeof obj === 'object') return obj;
            } catch (e) { /* try the next opening brace */ }
            break;
          }
        }
      }
    }
    return null;
  }

  /* grows text by the part of `next` that is not already at the end of `done` */
  function mergeText(done, next) {
    if (!next) return done || '';
    if (!done) return next;
    if (next === done) return done;
    if (next.startsWith(done)) return next;

    const max = Math.min(done.length, next.length);
    for (let k = max; k > 0; k--) {
      if (done.endsWith(next.slice(0, k))) return done + next.slice(k);
    }
    return done + (done.endsWith(' ') ? '' : ' ') + next;
  }

  const FILLER = new Set(['E', 'T', 'I', 'A', 'N', 'M', 'Е', 'Т', 'И', 'А', 'Н', 'М']);

  /* drops decodes that are only single-letter filler (noise signature) */
  function meaningful(text) {
    const raw = String(text || '').trim();
    const compact = raw.replace(/[\s\/]/g, '');
    if (compact.length < 3) return '';
    let filler = 0;
    for (const ch of compact) if (FILLER.has(ch)) filler++;
    if (filler / compact.length > 0.7) return '';
    return raw;
  }

  const api = { parseAction, mergeText, meaningful };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.UTIL = api;

})(typeof window !== 'undefined' ? window : globalThis);
