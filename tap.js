'use strict';

/* Runs inside the proxied WebSDR page (injected by relay.js).
   Taps the receiver's audio graph into a ScriptProcessor and forwards PCM to
   our page. The real output goes through a gain node that our page controls,
   so the receiver is audible by default and can be muted from the UI. */

(function () {
  if (window.__sdrTapInstalled) return;
  window.__sdrTapInstalled = true;

  if (!window.AudioNode || !(window.AudioContext || window.webkitAudioContext)) return;

  var origConnect = AudioNode.prototype.connect;
  var outGain = null;
  var procNode = null;
  var wiring = false;

  function ensureTap(destNode, ctx) {
    if (procNode) return;
    wiring = true;

    outGain = ctx.createGain();
    outGain.gain.value = 1;             /* audible by default; the page mutes */

    procNode = ctx.createScriptProcessor(4096, 1, 1);
    procNode.onaudioprocess = function (e) {
      var ch = e.inputBuffer.getChannelData(0);
      try {
        window.parent.postMessage({ type: 'sdr-pcm', rate: ctx.sampleRate, samples: Array.from(ch) }, '*');
      } catch (err) { /* parent gone */ }
    };

    origConnect.call(procNode, outGain);
    origConnect.call(outGain, destNode);

    wiring = false;
    window.__sdrTap = { silent: outGain, proc: procNode };

    window.addEventListener('message', function (ev) {
      var d = ev.data;
      if (!d || d.type !== 'sdr-audio') return;
      outGain.gain.value = d.on ? 1 : 0;
    });
  }

  AudioNode.prototype.connect = function (dest) {
    if (!wiring && dest instanceof AudioDestinationNode) {
      ensureTap(dest, this.context);
      origConnect.call(this, procNode);   /* tap for decoding */
      return origConnect.call(this, outGain);  /* audible path, gain set by the page */
    }
    return origConnect.apply(this, arguments);
  };
})();
