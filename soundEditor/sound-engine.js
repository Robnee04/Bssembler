/* Web Audio preview engine for Bssembler Sound Studio.
 * Mirrors the emulator's five-channel WAVE/SNDC behavior: square, sawtooth,
 * triangle, band-passed noise and sine; per-channel retrigger fade; duration in
 * 10 ms ticks; volume captured at note start. Supports scheduling ahead.
 */
(function (root) {
  'use strict';

  var WAVES = ['square', 'sawtooth', 'triangle', 'noise', 'sine'];

  function clamp(n, min, max) {
    n = Number(n);
    if (!Number.isFinite(n)) n = min;
    return Math.min(max, Math.max(min, n));
  }

  function PreviewEngine() {
    this.ctx = null;
    this.volume = 0.2;
    this.voices = [];
    this.waveState = [0, 1, 2, 3, 4];
  }

  PreviewEngine.isSupported = function () {
    return typeof window !== 'undefined' && !!(window.AudioContext || window.webkitAudioContext);
  };

  PreviewEngine.prototype.setVolume = function (value) {
    this.volume = clamp(value, 0, 1);
  };

  PreviewEngine.prototype.ensureContext = function () {
    if (!this.ctx) {
      var Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) throw new Error('Web Audio is not supported in this browser.');
      this.ctx = new Ctor();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(function () {});
    }
    return this.ctx;
  };

  PreviewEngine.prototype.now = function () {
    return this.ctx ? this.ctx.currentTime : 0;
  };

  PreviewEngine.prototype.resetWaves = function (waves) {
    if (Array.isArray(waves)) {
      for (var i = 0; i < 5; i++) {
        var w = Number(waves[i]);
        this.waveState[i] = Number.isFinite(w) ? clamp(Math.round(w), 0, 4) : i;
      }
    } else {
      this.waveState = [0, 1, 2, 3, 4];
    }
  };

  PreviewEngine.prototype.scheduleWave = function (channel, wave) {
    channel = Math.round(Number(channel));
    wave = Math.round(Number(wave));
    if (!(channel >= 0 && channel < 5 && wave >= 0 && wave < WAVES.length)) return false;
    this.waveState[channel] = wave;
    return true;
  };

  PreviewEngine.prototype.waveForChannel = function (channel) {
    return this.waveState[channel] == null ? channel : this.waveState[channel];
  };

  PreviewEngine.prototype.removeVoice = function (voice) {
    var idx = this.voices.indexOf(voice);
    if (idx !== -1) this.voices.splice(idx, 1);
    try { voice.source.disconnect(); } catch (e) {}
    try { voice.gain.disconnect(); } catch (e) {}
    if (voice.filter) { try { voice.filter.disconnect(); } catch (e) {} }
  };

  PreviewEngine.prototype.cleanupVoice = function (voice) {
    voice.ended = true;
    this.removeVoice(voice);
  };

  PreviewEngine.prototype.cutVoiceAt = function (voice, cutTime, fade) {
    if (voice.ended || voice.released) return;
    fade = fade == null ? 0.01 : fade;
    if (cutTime >= voice.endTime) return;
    var g = voice.gain.gain;
    if (cutTime <= voice.startTime + 0.0005) {
      // The voice has not started yet: silence it and stop just after its start.
      try {
        g.cancelScheduledValues(voice.startTime);
        g.setValueAtTime(0, voice.startTime);
        g.setValueAtTime(0, voice.endTime);
      } catch (e) {}
      var stopAt = voice.startTime + 0.002;
      try {
        voice.source.stop(stopAt);
        voice.stopTime = stopAt;
      } catch (e2) {}
      voice.released = true;
      voice.endTime = Math.min(voice.endTime, voice.startTime);
      return;
    }
    try {
      if (typeof g.cancelAndHoldAtTime === 'function') {
        g.cancelAndHoldAtTime(cutTime);
      } else {
        g.cancelScheduledValues(cutTime);
        g.setValueAtTime(voice.volume, cutTime);
      }
    } catch (e3) {
      try { g.cancelScheduledValues(cutTime); g.setValueAtTime(voice.volume, cutTime); } catch (e4) {}
    }
    try { g.linearRampToValueAtTime(0, cutTime + fade); } catch (e5) {}
    var stop = Math.min(voice.stopTime, cutTime + fade + 0.002);
    try {
      voice.source.stop(stop);
      voice.stopTime = stop;
    } catch (e6) {}
    voice.released = true;
    voice.endTime = Math.min(voice.endTime, cutTime + fade);
  };

  PreviewEngine.prototype.cancelFutureVoice = function (voice, time) {
    if (voice.ended || voice.released) return;
    if (voice.startTime >= time - 0.0005) {
      this.cutVoiceAt(voice, voice.startTime, 0.005);
    } else {
      this.cutVoiceAt(voice, time, 0.01);
    }
  };

  /* Schedule a note on a channel. `time` is in AudioContext seconds and
   * defaults to now. The channel waveform is taken from the scheduling-time
   * waveState, matching WAVE assigning future notes only. */
  PreviewEngine.prototype.scheduleNote = function (channel, note, octave, durationTicks, time) {
    channel = Math.round(Number(channel));
    note = Math.round(Number(note));
    octave = Math.round(Number(octave));
    durationTicks = Math.round(Number(durationTicks));
    if (!(channel >= 0 && channel < 5)) return null;
    if (!(durationTicks > 0)) return null;
    if (!Number.isFinite(note) || !Number.isFinite(octave)) return null;
    var ctx = this.ensureContext();
    var startTime = Number.isFinite(time) ? Math.max(time, ctx.currentTime) : ctx.currentTime;
    var endTime = startTime + durationTicks * 0.01;

    // Retrigger behavior: any earlier voice on this channel is cut at the new
    // note's start time; a voice scheduled even later is cancelled.
    for (var i = 0; i < this.voices.length; i++) {
      var existing = this.voices[i];
      if (existing.channel !== channel || existing.ended || existing.released) continue;
      if (existing.startTime >= startTime - 0.0005) {
        this.cancelFutureVoice(existing, startTime);
      } else if (existing.endTime > startTime) {
        this.cutVoiceAt(existing, startTime, 0.01);
      }
    }

    var wave = this.waveForChannel(channel);
    var volume = this.volume;
    var gain = ctx.createGain();
    gain.connect(ctx.destination);
    gain.gain.setValueAtTime(volume, startTime);
    gain.gain.setValueAtTime(volume, Math.max(startTime, endTime - 0.005));
    gain.gain.linearRampToValueAtTime(0, endTime);

    var frequency = 440 * Math.pow(2, (octave - 4) + (note - 9) / 12);
    var source;
    var filter = null;
    if (wave === 3) {
      var bufferSize = Math.max(1, Math.round(ctx.sampleRate * durationTicks / 100));
      var noiseBuffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
      var data = noiseBuffer.getChannelData(0);
      for (var n = 0; n < bufferSize; n++) data[n] = Math.random() * 2 - 1;
      source = ctx.createBufferSource();
      source.buffer = noiseBuffer;
      filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = frequency;
      source.connect(filter);
      filter.connect(gain);
    } else {
      source = ctx.createOscillator();
      source.type = WAVES[wave];
      source.frequency.value = frequency;
      source.connect(gain);
    }

    var voice = {
      channel: channel,
      source: source,
      gain: gain,
      filter: filter,
      wave: wave,
      note: note,
      octave: octave,
      durationTicks: durationTicks,
      frequency: frequency,
      startTime: startTime,
      endTime: endTime,
      stopTime: endTime + 0.001,
      volume: volume,
      released: false,
      ended: false,
    };
    var self = this;
    source.onended = function () { self.cleanupVoice(voice); };
    this.voices.push(voice);
    try {
      source.start(startTime);
      source.stop(voice.stopTime);
    } catch (e) {
      voice.ended = true;
      this.removeVoice(voice);
      return null;
    }
    return voice;
  };

  PreviewEngine.prototype.auditionWave = function (wave, note, octave, durationTicks) {
    wave = clamp(Math.round(Number(wave) || 0), 0, 4);
    note = note == null ? 9 : Math.round(Number(note));
    octave = octave == null ? 4 : Math.round(Number(octave));
    durationTicks = durationTicks == null ? 24 : Math.round(Number(durationTicks));
    var ctx = this.ensureContext();
    var t = ctx.currentTime + 0.01;
    this.scheduleWave(0, wave);
    return this.scheduleNote(0, note, octave, durationTicks, t);
  };

  PreviewEngine.prototype.stopAll = function () {
    if (!this.ctx) return;
    var now = this.ctx.currentTime;
    var list = this.voices.slice();
    for (var i = 0; i < list.length; i++) {
      var voice = list[i];
      if (voice.ended || voice.released) continue;
      // Voices that already started before now fade from now; voices scheduled
      // for the future are silenced before they begin.
      if (voice.startTime <= now) this.cutVoiceAt(voice, now, 0.01);
      else this.cutVoiceAt(voice, voice.startTime, 0.005);
    }
  };

  /* Return per-channel activity for UI meters. */
  PreviewEngine.prototype.getActivity = function (now) {
    var out = [];
    for (var c = 0; c < 5; c++) out.push({ active: false, voice: null });
    if (!this.ctx) return out;
    if (now == null) now = this.ctx.currentTime;
    for (var i = 0; i < this.voices.length; i++) {
      var v = this.voices[i];
      if (v.ended) continue;
      // A released voice is fading out; keep it visible for its short tail.
      if (now + 0.004 < v.startTime || now >= v.endTime) continue;
      var cur = out[v.channel];
      if (!cur.active) {
        cur.active = true;
        cur.voice = v;
      } else {
        var old = cur.voice;
        var vBetter = (!v.released && old.released) || (v.released === old.released && v.startTime >= old.startTime);
        if (vBetter) cur.voice = v;
      }
    }
    return out;
  };

  PreviewEngine.prototype.isPlayingAny = function (now) {
    var act = this.getActivity(now);
    for (var i = 0; i < act.length; i++) if (act[i].active) return true;
    return false;
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = { PreviewEngine: PreviewEngine };
  root.BssSoundEngine = { PreviewEngine: PreviewEngine };
})(typeof globalThis !== 'undefined' ? globalThis : this);
