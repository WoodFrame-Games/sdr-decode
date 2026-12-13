'use strict';

/* Runs inside the proxied WebSDR page (injected by relay.js).
   Taps the receiver's audio graph into a ScriptProcessor and forwards PCM
   to our page, while routing the real output through a zero gain so nothing
   is audible on the desktop. */

(function () {
  if (window.__sdrTapInstalled) return;
  window.__sdrTapInstalled = true;

  if (!window.AudioNode || !(window.AudioContext || window.webkitAudioContext)) return;

  var origConnect = AudioNode.prototype.connect;
  var silentGain = null;
  var procNode = null;
  var wiring = false;

  function ensureTap(destNode, ctx) {
    if (procNode) return;
    wiring = true;

    silentGain = ctx.createGain();
    silentGain.gain.value = 1;          // audible by default; the page can mute it

    procNode = ctx.createScriptProcessor(4096, 1, 1);
    procNode.onaudioprocess = function (e) {
      var ch = e.inputBuffer.getChannelData(0);
      try {
        window.parent.postMessage({ type: 'sdr-pcm', rate: ctx.sampleRate, samples: Array.from(ch) }, '*');
      } catch (err) { /* parent gone */ }
    };

    origConnect.call(procNode, silentGain);
    origConnect.call(silentGain, destNode);

    wiring = false;
    window.__sdrTap = { silent: silentGain, proc: procNode };

    window.addEventListener('message', function (ev) {
      var d = ev.data;
      if (!d || d.type !== 'sdr-audio') return;
      silentGain.gain.value = d.on ? 1 : 0;
    });
  }

  AudioNode.prototype.connect = function (dest) {
    if (!wiring && dest instanceof AudioDestinationNode) {
      ensureTap(dest, this.context);
      origConnect.call(this, procNode);      // tap the audio
      return origConnect.call(this, silentGain);  // keep graph running, silent
    }
    return origConnect.apply(this, arguments);
  };
})();
