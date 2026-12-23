/**
 * Sound. Three modes:
 *
 *   off      silence
 *   chime    the 528Hz phase tone and the 880 / 1174.66Hz completion bell,
 *            carried over unchanged from the previous build
 *   ambient  a soft pad that rises through the inhale, holds at the top, falls
 *            back through the exhale and drops away to nothing in the wait
 *   voice    nothing here — see voice.js; only the completion bell is shared
 *
 * The pad is driven the way the ring is: at each phase boundary the whole
 * phase's envelope is handed to the audio thread as a value curve on the
 * AudioContext clock (`phase()`), so between boundaries nothing runs on the
 * main thread at all. The previous version wrote parameters from a timer ten
 * times a second, which is exactly what Low Power Mode throttles.
 *
 * The AudioContext is created lazily on the first user gesture. Creating it at
 * load (as the previous build did) means Safari hands back a suspended context
 * that never starts.
 *
 * Everything is synthesised — there are no audio files to download, so the app
 * still works offline from the cached shell alone.
 */

let ctx = null;
let master = null;
let mode = 'off';
let pad = null;
let retiring = [];
let noise = null;
let duckTimer = 0;
let warmTimer = 0;
let idleTimer = 0;
let scheduledCue = null;
let pendingCue = null;
let cueResyncTimer = 0;
let cueToken = 0;
let pendingPhase = null;
let phaseToken = 0;
let needsPrimingResync = false;
let scratchEnvelope = null;

/* -------------------------------------------------------------------------
   Ambient tuning

   Every number that shapes the pad lives here so it can be adjusted by ear
   without reading the graph code below.
   ------------------------------------------------------------------------- */

const AMBIENT = {
  // Fixed pitches — an open stack of octaves and fifths on C. The pad never
  // glides; the phase envelope moves timbre and level instead. A drone that
  // slides in pitch reads as a siren.
  voices: [
    { hz: 65.41,  type: 'sine',     gain: 0.55, pan: 0.0,   detune: -4 }, // C2, the floor
    { hz: 130.81, type: 'sine',     gain: 1.0,  pan: -0.25, detune: 3 },  // C3, the body
    { hz: 196.0,  type: 'triangle', gain: 0.28, pan: 0.3,   detune: -6 }, // G3, a little edge
    { hz: 261.63, type: 'sine',     gain: 0.3,  pan: -0.15, detune: 5 },  // C4
    { hz: 392.0,  type: 'sine',     gain: 0.22, pan: 0.35,  detune: -3, bloom: true } // G4
  ],

  // The bloom voice stays out of the way until the top of the breath, so the
  // chord opens up rather than simply getting louder.
  bloomFrom: 0.6,

  // The envelope drives the lowpass. Closed at the bottom, open at the top.
  cutoffLow: 300,
  cutoffHigh: 1500,
  filterQ: 0.5,

  // Pad level. `floor` is the wait — almost nothing, so the bottom of the
  // cycle is unmistakable.
  levelFloor: 0.004,
  levelLow: 0.05,
  levelHigh: 0.13,
  curve: 1.6,

  // Smoothing. Slower on the way down so the exhale is a release rather than
  // a gate closing.
  glideIn: 0.18,
  glideOut: 0.42,

  // Filtered noise that swells towards the top of the breath. Reads as air.
  airLevel: 0.05,
  airFrom: 0.25,        // silent below this much of the envelope
  airHz: 620,
  airQ: 0.7,

  // The hold is parked at full level, which on its own sounds frozen rather
  // than suspended. A slow shallow tremolo keeps it alive without moving where
  // the level sits. Set shimmerDepth to 0 for a completely static hold.
  shimmerHz: 3.5,
  shimmerDepth: 0.012,

  // A soft "wush" at each phase boundary — textural, never percussive: the
  // filter lifts by this much over `swellRise` seconds and settles back over
  // `swellSettle` (a time constant).
  swellLift: 700,
  swellRise: 0.09,
  swellSettle: 0.22,
  swellSeconds: 0.45,

  // Lightweight stereo room: four mutually-prime damped feedback delay lines
  // (T60 ~2.3s) replacing a continuous 2.8s stereo FFT ConvolverNode for a
  // fraction of the audio-thread CPU and zero impulse-generation startup cost.
  reverbSend: 0.22,
  reverbDampHz: 2200,
  reverbLines: [
    { delay: 0.059, feedback: 0.84, pan: -0.75 },
    { delay: 0.083, feedback: 0.78, pan: 0.75 },
    { delay: 0.113, feedback: 0.71, pan: -0.35 },
    { delay: 0.149, feedback: 0.64, pan: 0.35 }
  ],

  fadeIn: 2.5,
  fadeOut: 2.0,
  duckUnderBell: 0.35   // how far the pad drops when the completion bell lands
};

const MASTER_LEVEL = 1;

/* -------------------------------------------------------------------------
   Context
   ------------------------------------------------------------------------- */

function cancelIdleSuspend() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = 0;
  }
}

function hasActiveAudio() {
  return Boolean(pad || retiring.length > 0 || scheduledCue || pendingCue || pendingPhase);
}

function cancelPendingPhase() {
  phaseToken += 1;
  pendingPhase = null;
}

function suspendContext() {
  if (!ctx || ctx.state !== 'running') return;
  needsPrimingResync = true;
  ctx.suspend().catch(() => {});
}

function scheduleIdleSuspend(delayMs) {
  cancelIdleSuspend();
  if (!ctx) return;
  if (delayMs <= 0) {
    if (!hasActiveAudio()) suspendContext();
    return;
  }
  idleTimer = setTimeout(() => {
    idleTimer = 0;
    if (!hasActiveAudio()) suspendContext();
  }, delayMs);
  if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref();
}

function context() {
  if (!ctx) {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    try {
      // 'playback' lets iOS CoreAudio, Windows WASAPI, and Ubuntu PipeWire use
      // larger power-saving audio buffers instead of waking every ~10ms.
      ctx = new Ctor({ latencyHint: 'playback' });
    } catch (e) {
      try {
        ctx = new Ctor();
      } catch (err) {
        console.warn('Audio unavailable', err);
        return null;
      }
    }
    needsPrimingResync = true;
  }
  return ctx;
}

/**
 * Single output stage. Every voice goes through this, so levels stay balanced
 * against each other and the pad can be faded as a whole.
 */
function output() {
  const c = context();
  if (!c) return null;
  if (!master) {
    master = c.createGain();
    master.gain.setValueAtTime(MASTER_LEVEL, c.currentTime);
    master.connect(c.destination);
  }
  return master;
}

/** Call from a user gesture handler before anything else needs to make noise. */
export function unlock() {
  if (mode === 'off') return;
  cancelIdleSuspend();
  const c = context();
  if (!c) return;
  if (c.state === 'suspended') {
    const p = c.resume();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        // Voice mode only needs Web Audio for the final completion bell;
        // once iOS unlock completes, let the audio hardware thread sleep.
        if (mode === 'voice' && !hasActiveAudio()) scheduleIdleSuspend(50);
      }).catch(() => {});
    }
  } else if (mode === 'voice' && !hasActiveAudio()) {
    scheduleIdleSuspend(50);
  }
}

/**
 * Pre-build the white-noise buffer off the tap / phase-1 critical path
 * (e.g. during the lead-in) so turn 1 does not stall.
 */
export function warmAmbient() {
  if (mode !== 'ambient') return;
  const c = context();
  if (!c) return;
  if (noise && noise.sampleRate === c.sampleRate) return;
  if (warmTimer) return;
  warmTimer = setTimeout(() => {
    warmTimer = 0;
    if (mode !== 'ambient' || !ctx) return;
    noiseBuffer(ctx);
  }, 0);
}

export function setMode(next) {
  if (next !== mode) {
    cancelCue();
    cancelPendingPhase();
  }
  mode = next;
  if (mode !== 'ambient') stopPad();
  if (mode === 'off' && !hasActiveAudio()) scheduleIdleSuspend(0);
}

export function getMode() {
  return mode;
}

/* -------------------------------------------------------------------------
   Chime
   ------------------------------------------------------------------------- */

function phaseChime(t) {
  const c = context();
  const out = output();
  if (!c || !out) return;
  const gain = c.createGain();
  gain.connect(out);

  const osc = c.createOscillator();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(528, t);
  gain.gain.setValueAtTime(0, t);
  gain.gain.linearRampToValueAtTime(0.5, t + 0.01);
  gain.gain.linearRampToValueAtTime(0, t + 0.3);
  osc.connect(gain);
  osc.onended = () => {
    try { gain.disconnect(); } catch (e) { /* ignore */ }
  };
  osc.start(t);
  osc.stop(t + 0.3);
  return [osc];
}

function completionBell(t) {
  const c = context();
  const out = output();
  if (!c || !out) return;
  const gain = c.createGain();
  gain.connect(out);

  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(0.45, t + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + 1.2);

  return [880, 1174.66].map((frequency, i) => {
    const osc = c.createOscillator();
    osc.type = i === 0 ? 'sine' : 'triangle';
    osc.frequency.setValueAtTime(frequency, t);
    osc.connect(gain);
    if (i === 1) {
      osc.onended = () => {
        try { gain.disconnect(); } catch (e) { /* ignore */ }
      };
    }
    osc.start(t);
    osc.stop(t + 1.2);
    return osc;
  });
}

/* -------------------------------------------------------------------------
   Ambient pad
   ------------------------------------------------------------------------- */

/** White noise to loop for the air layer. Two seconds is past hearing the seam. */
function noiseBuffer(c) {
  if (noise && noise.sampleRate === c.sampleRate) return noise;
  const length = Math.floor(c.sampleRate * 2);
  const buffer = c.createBuffer(1, length, c.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i += 1) data[i] = Math.random() * 2 - 1;
  noise = buffer;
  return noise;
}

/**
 * Where the pad sits `p` of the way through a phase of this kind, as a single
 * 0–1 number:
 *
 *   in     climbs to the maximum by the end of the inhale
 *   hold   parked at that maximum, unchanged
 *   out    falls back down through the exhale
 *   wait   the bottom — level drops to `levelFloor`, near silence
 *
 * The inhale and exhale follow the same ease-in-out-sine the engine uses for
 * the breath itself (`0.5 - cos(πp)/2`), shaped by `curve`. Pure, and exported
 * so the tests can hold it against the engine's easing.
 */
export function envelopeAt(kind, p) {
  if (kind === 'hold') return 1;
  if (kind === 'wait') return 0;
  const fill = 0.5 - Math.cos(Math.PI * Math.max(0, Math.min(1, p))) / 2;
  const breath = kind === 'out' ? 1 - fill : fill;
  return Math.pow(breath, AMBIENT.curve);
}

/** `count` samples of the envelope from `p0` to 1, for setValueCurveAtTime. */
export function sampleEnvelope(kind, p0, count) {
  const out = new Float32Array(count);
  fillEnvelope(out, kind, p0, count);
  return out;
}

function fillEnvelope(target, kind, p0, count) {
  for (let i = 0; i < count; i += 1) {
    const t = count === 1 ? 1 : i / (count - 1);
    target[i] = envelopeAt(kind, p0 + (1 - p0) * t);
  }
}

/**
 * Lightweight stereo feedback-delay room: four mutually-prime delay lines with
 * gentle lowpass damping inside each feedback loop. Gives the pad warm space
 * at a fraction of a 2.8s stereo FFT ConvolverNode's CPU cost.
 */
function createRoomReverb(c, env, out, stereo, t) {
  if (typeof c.createDelay !== 'function') return { send: null, nodes: [], feedbacks: [] };

  const send = c.createGain();
  send.gain.setValueAtTime(AMBIENT.reverbSend, t);
  env.connect(send);

  const nodes = [send];
  const feedbacks = [];

  for (const line of AMBIENT.reverbLines) {
    const delay = c.createDelay(0.5);
    delay.delayTime.setValueAtTime(line.delay, t);

    const damp = c.createBiquadFilter();
    damp.type = 'lowpass';
    damp.frequency.setValueAtTime(AMBIENT.reverbDampHz, t);
    damp.Q.setValueAtTime(0.5, t);

    const fb = c.createGain();
    fb.gain.setValueAtTime(line.feedback, t);

    send.connect(delay);
    delay.connect(damp);
    damp.connect(fb);
    fb.connect(delay);

    if (stereo) {
      const panner = c.createStereoPanner();
      panner.pan.setValueAtTime(line.pan, t);
      damp.connect(panner);
      panner.connect(out);
      nodes.push(panner);
    } else {
      damp.connect(out);
    }

    nodes.push(delay, damp, fb);
    feedbacks.push(fb);
  }

  return { send, nodes, feedbacks };
}

function startPad() {
  const c = context();
  const out = output();
  if (!c || !out || pad) return;

  cancelIdleSuspend();

  if (duckTimer) {
    clearTimeout(duckTimer);
    duckTimer = 0;
  }

  // Pausing and resuming inside the fade-out window would otherwise build a
  // second pad on top of the first one and double the volume.
  clearRetiring();

  const stereo = typeof c.createStereoPanner === 'function';
  const t = c.currentTime;

  // Pad bus: voices -> filter -> level -> envelope -> (dry + room) -> master.
  const level = c.createGain();
  level.gain.setValueAtTime(AMBIENT.levelFloor, t);

  const filter = c.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.setValueAtTime(AMBIENT.cutoffLow, t);
  filter.Q.setValueAtTime(AMBIENT.filterQ, t);
  filter.connect(level);

  // Fades the whole pad in at the start of a session and out at the end,
  // separately from the phase-driven level so the two never fight.
  const env = c.createGain();
  env.gain.setValueAtTime(0.0001, t);
  env.gain.setTargetAtTime(1, t, AMBIENT.fadeIn / 3);
  level.connect(env);
  env.connect(out);

  const room = createRoomReverb(c, env, out, stereo, t);

  // The shimmer rides into the level AudioParam. Web Audio sums a param's
  // scheduled value with whatever is connected to it, so this layers on top of
  // the curves phase() schedules instead of fighting them.
  const lfo = c.createOscillator();
  lfo.type = 'sine';
  lfo.frequency.setValueAtTime(AMBIENT.shimmerHz, t);
  const lfoDepth = c.createGain();
  lfoDepth.gain.setValueAtTime(0, t);
  lfo.connect(lfoDepth);
  lfoDepth.connect(level.gain);
  lfo.start();

  const voices = AMBIENT.voices.map((spec) => {
    const osc = c.createOscillator();
    osc.type = spec.type;
    osc.frequency.setValueAtTime(spec.hz, t);
    // A few cents apart so the stack shimmers instead of beating at a fixed rate.
    if (osc.detune) osc.detune.setValueAtTime(spec.detune, t);

    const gain = c.createGain();
    gain.gain.setValueAtTime(spec.bloom ? 0.0001 : spec.gain, t);
    osc.connect(gain);

    if (stereo) {
      const panner = c.createStereoPanner();
      panner.pan.setValueAtTime(spec.pan, t);
      gain.connect(panner);
      panner.connect(filter);
    } else {
      gain.connect(filter);
    }

    osc.start();
    return { osc, gain, spec };
  });

  // Air layer, into the envelope so it gets the same fade and the same room.
  const air = c.createBufferSource();
  air.buffer = noiseBuffer(c);
  air.loop = true;
  const airFilter = c.createBiquadFilter();
  airFilter.type = 'bandpass';
  airFilter.frequency.setValueAtTime(AMBIENT.airHz, t);
  airFilter.Q.setValueAtTime(AMBIENT.airQ, t);
  const airGain = c.createGain();
  airGain.gain.setValueAtTime(0.0001, t);
  air.connect(airFilter);
  airFilter.connect(airGain);
  airGain.connect(env);
  air.start();

  pad = {
    level,
    filter,
    env,
    send: room.send,
    reverbNodes: room.nodes,
    reverbFeedbacks: room.feedbacks,
    voices,
    air,
    airGain,
    airFilter,
    lfo,
    lfoDepth,
    retireTimer: 0
  };
}

function disconnectGraph(graph) {
  const nodes = [
    graph.env,
    ...(graph.reverbNodes || []),
    graph.lfoDepth,
    graph.level,
    graph.filter,
    graph.airGain,
    graph.airFilter
  ];
  for (const node of nodes) {
    if (!node || typeof node.disconnect !== 'function') continue;
    try { node.disconnect(); } catch (e) { /* already disconnected */ }
  }
}

function stopPad() {
  if (duckTimer) {
    clearTimeout(duckTimer);
    duckTimer = 0;
  }
  if (!pad || !ctx) return;
  const graph = pad;
  const t = ctx.currentTime;
  pad = null;

  // When the AudioContext is already suspended, ctx.currentTime is frozen and
  // a scheduled fade cannot advance — stop and disconnect immediately so the
  // old pad cannot resume on top of a new one later.
  if (ctx.state === 'suspended') {
    silence(graph, t, 0.001, t);
    disconnectGraph(graph);
    return;
  }

  const dead = t + AMBIENT.fadeOut + 0.3;

  // The oscillators keep running while the tail fades, so hold on to the graph
  // until they are actually gone.
  retiring.push(graph);
  graph.retireTimer = setTimeout(() => {
    graph.retireTimer = 0;
    retiring = retiring.filter((g) => g !== graph);
    disconnectGraph(graph);
    if (!hasActiveAudio()) scheduleIdleSuspend(50);
  }, (AMBIENT.fadeOut + 0.4) * 1000);

  silence(graph, t, AMBIENT.fadeOut / 3, dead);
}

/** Cut short anything still fading out. */
function clearRetiring(immediate = false) {
  if (!ctx || retiring.length === 0) return;
  const t = ctx.currentTime;
  for (const graph of retiring) {
    if (graph.retireTimer) {
      clearTimeout(graph.retireTimer);
      graph.retireTimer = 0;
    }
    if (immediate) {
      silence(graph, t, 0.001, t);
      disconnectGraph(graph);
    } else {
      silence(graph, t, 0.03, t + 0.2);
      setTimeout(() => disconnectGraph(graph), 250);
    }
  }
  retiring = [];
}

function silence(graph, at, timeConstant, dead) {
  try {
    clearParam(graph.env.gain, at);
    graph.env.gain.setTargetAtTime(0.0001, at + 0.001, timeConstant);
    clearParam(graph.lfoDepth.gain, at);
    graph.lfoDepth.gain.setTargetAtTime(0, at + 0.001, 0.2);
    if (graph.reverbFeedbacks) {
      for (const fb of graph.reverbFeedbacks) {
        clearParam(fb.gain, at);
        fb.gain.setTargetAtTime(0, at + 0.001, timeConstant);
      }
    }
    graph.voices.forEach(({ osc }) => osc.stop(dead));
    graph.air.stop(dead);
    graph.lfo.stop(dead);
  } catch (e) {
    /* already stopped */
  }
}

/**
 * A quiet bell at each phase boundary, pitched by phase.
 *
 * The pad tells you where in the breath you are; these tell you which phase
 * just began without having to open your eyes. The pair rises into the top of
 * the breath and falls away into the bottom. Roughly a quarter the level of
 * chime mode, sine rather than triangle, so it sits inside the pad instead of
 * on top of it.
 */
const AMBIENT_BELL = {
  in: 523.25,    // C5
  hold: 659.25,  // E5 — highest, lungs full
  out: 392.0,    // G4
  wait: 261.63   // C4 — lowest, lungs empty
};

function ambientBell(kind, t) {
  const c = context();
  const out = output();
  if (!c || !out) return;
  const freq = AMBIENT_BELL[kind];
  if (!freq) return;

  const gain = c.createGain();
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(0.12, t + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.55);
  gain.connect(out);

  const osc = c.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(freq, t);
  osc.connect(gain);
  osc.onended = () => {
    try { gain.disconnect(); } catch (e) { /* ignore */ }
  };
  osc.start(t);
  osc.stop(t + 0.55);
  return [osc];
}

/** Samples per second in a scheduled curve. Web Audio interpolates linearly
 *  between samples, so 20 Hz is smooth for a multi-second cosine glide. */
const CURVE_RATE = 20;

/** Hz above the base cutoff, `t` seconds after a boundary: the "wush". */
function swellBump(t) {
  if (t >= AMBIENT.swellSeconds) return 0;
  const { swellLift, swellRise, swellSettle } = AMBIENT;
  return swellLift * (t < swellRise ? t / swellRise : Math.exp(-(t - swellRise) / swellSettle));
}

/**
 * Cancel any active or future automation on `param` without throwing if a
 * `setValueCurveAtTime` from the previous phase is still active at `at`.
 * `cancelScheduledValues(at)` leaves an already-started curve alive, which
 * causes subsequent scheduling at `at` to throw `NotSupportedError`.
 */
function clearParam(param, at) {
  if (typeof param.cancelAndHoldAtTime === 'function') {
    param.cancelAndHoldAtTime(at);
  } else {
    const current = param.value;
    param.cancelScheduledValues(0);
    param.setValueAtTime(current, at);
  }
}

/**
 * Hand a parameter a whole curve. Anchored at its current value first so a
 * seek or a resume glides into the curve over a few tens of milliseconds
 * instead of jumping — at an ordinary boundary the two already meet.
 */
function scheduleCurve(param, values, at, seconds) {
  clearParam(param, at);
  const lead = Math.max(0.015, Math.min(0.05, seconds / 2));
  param.linearRampToValueAtTime(values[0], at + lead);
  const curveStart = at + lead + 0.001;
  const curveDur = seconds - lead - 0.011;
  if (values.length > 1 && curveDur > 0.01) {
    param.setValueCurveAtTime(values, curveStart, curveDur);
  }
}

/** Ease a parameter to one value and leave it there (holds and waits). */
function settle(param, value, at, timeConstant) {
  clearParam(param, at);
  param.setTargetAtTime(value, at + 0.001, timeConstant);
}

/**
 * Map a `performance.now()` timestamp onto `c.currentTime` at the speakers,
 * compensating for `baseLatency + outputLatency` via `getOutputTimestamp()`
 * when available and fresh.
 */
function contextTimeFor(c, targetPerfMs) {
  const stamp = c.getOutputTimestamp?.();
  // The last output timestamp can predate a suspension. Never add the
  // paused interval back onto the time remaining until this boundary.
  const deadline = c.currentTime + (targetPerfMs - performance.now()) / 1000;
  const target = stamp?.performanceTime > 0
    ? stamp.contextTime + (targetPerfMs - stamp.performanceTime) / 1000
    : deadline;
  return Math.min(target, deadline);
}

function applyPhase(kind, durationSec, elapsedSec, cue, sampledAtMs) {
  if (mode !== 'ambient') return;
  if (!pad) startPad();
  if (!pad || !ctx) return;

  const at = ctx.currentTime;
  const nowMs = performance.now();
  const baseMs = sampledAtMs != null ? sampledAtMs : nowMs;
  const boundaryMs = baseMs + Math.max(0, durationSec - elapsedSec) * 1000;
  // Align the curve end with the speaker-time boundary (matching scheduleCue)
  // so `latencyHint: 'playback'` output latency does not push peaks past the bell.
  const endCtx = contextTimeFor(ctx, boundaryMs);
  const remaining = Math.max(0, endCtx - at);
  const p0 = durationSec > 0 ? Math.min(1, Math.max(0, (durationSec - remaining) / durationSec)) : 1;
  const moving = (kind === 'in' || kind === 'out') && remaining > 0.05;

  const A = AMBIENT;
  const level = (a) => (kind === 'wait' ? A.levelFloor : A.levelLow + (A.levelHigh - A.levelLow) * a);
  const cutoff = (a) => A.cutoffLow + (A.cutoffHigh - A.cutoffLow) * a;
  const bloom = (spec, a) => Math.max(0.0001, spec.gain * Math.max(0, a - A.bloomFrom) / (1 - A.bloomFrom));
  const air = (a) => (kind === 'wait' ? 0.0001 : Math.max(0.0001, A.airLevel * Math.max(0, a - A.airFrom) / (1 - A.airFrom)));
  const airCutoff = (a) => A.airHz * (1 + 0.6 * a);

  if (moving) {
    const count = Math.max(2, Math.ceil(remaining * CURVE_RATE));
    if (!scratchEnvelope || scratchEnvelope.length < count) {
      scratchEnvelope = new Float32Array(count);
    }
    fillEnvelope(scratchEnvelope, kind, p0, count);
    const amount = scratchEnvelope;
    const map = (fn) => {
      const out = new Float32Array(count);
      for (let i = 0; i < count; i += 1) out[i] = fn(amount[i], (i / (count - 1)) * remaining);
      return out;
    };
    scheduleCurve(pad.level.gain, map(level), at, remaining);
    scheduleCurve(pad.filter.frequency, map((a, t) => cutoff(a) + (cue ? swellBump(t) : 0)), at, remaining);
    for (const voice of pad.voices) {
      if (voice.spec.bloom) scheduleCurve(voice.gain.gain, map((a) => bloom(voice.spec, a)), at, remaining);
    }
    scheduleCurve(pad.airGain.gain, map(air), at, remaining);
    scheduleCurve(pad.airFilter.frequency, map(airCutoff), at, remaining);
  } else {
    // Settle more slowly on the way down, so the wait feels like a release.
    const a = envelopeAt(kind, 1);
    const glide = kind === 'wait' ? A.glideOut : A.glideIn;
    settle(pad.level.gain, level(a), at, glide);
    if (cue) {
      // The wush on a hold or wait: lift, then settle onto the phase's cutoff.
      const f = pad.filter.frequency;
      const current = f.value;
      clearParam(f, at);
      f.linearRampToValueAtTime(current + A.swellLift, at + A.swellRise);
      f.setTargetAtTime(cutoff(a), at + A.swellRise, A.swellSettle);
    } else {
      settle(pad.filter.frequency, cutoff(a), at, glide);
    }
    for (const voice of pad.voices) {
      if (voice.spec.bloom) settle(voice.gain.gain, bloom(voice.spec, a), at, glide);
    }
    settle(pad.airGain.gain, air(a), at, glide);
    settle(pad.airFilter.frequency, airCutoff(a), at, glide);
  }

  // Only the hold shimmers — everywhere else the movement is the envelope.
  settle(pad.lfoDepth.gain, kind === 'hold' ? A.shimmerDepth : 0, at, 0.15);
}

/**
 * Schedule the rest of a phase on the audio clock.
 *
 * Called on every phase event, with how far into the phase the session clock
 * already is — so, like the ring, this is equally how a phase starts, how a
 * resumed session picks the pad back up, and how one back from the background
 * lands where it should. `cue` is true only for a boundary the session
 * actually crossed; it adds the swell.
 */
export function phase(kind, durationSec, elapsedSec, cue, sampledAtMs) {
  if (mode !== 'ambient') return;
  cancelIdleSuspend();
  cancelPendingPhase();
  const c = context();
  if (!c) return;
  if (c.state === 'suspended') {
    const token = phaseToken;
    const baseMs = sampledAtMs != null ? sampledAtMs : performance.now();
    pendingPhase = { kind, durationSec, elapsedSec, cue, baseMs, token };
    const p = c.resume();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        if (!pendingPhase || pendingPhase.token !== token) return;
        pendingPhase = null;
        if (mode !== 'ambient' || !ctx || ctx.state !== 'running') return;
        applyPhase(kind, durationSec, elapsedSec, cue, baseMs);
      }).catch(() => {});
    }
    return;
  }
  applyPhase(kind, durationSec, elapsedSec, cue, sampledAtMs);
}

/* -------------------------------------------------------------------------
   Public cues
   ------------------------------------------------------------------------- */

function cueAt(kind, time) {
  if (kind === null) return completionBell(time);
  if (mode === 'chime') return phaseChime(time);
  if (mode === 'ambient') return ambientBell(kind, time);
}

function clearCueResync() {
  if (cueResyncTimer) {
    clearTimeout(cueResyncTimer);
    cueResyncTimer = 0;
  }
}

function cancelCue() {
  cueToken += 1;
  pendingCue = null;
  clearCueResync();
  if (!scheduledCue) return;
  for (const source of scheduledCue.sources) {
    try { source.stop(); } catch (e) { /* already stopped */ }
  }
  scheduledCue = null;
}

function commitCue(c, kind, boundaryMs, token, allowResync) {
  if (token !== cueToken || !c || c.state !== 'running') return;
  if (mode === 'off' || (mode === 'voice' && kind !== null)) return;
  const remainingMs = boundaryMs - performance.now();
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return;

  const stamp = c.getOutputTimestamp?.();
  const time = Math.max(c.currentTime, contextTimeFor(c, boundaryMs));
  const sources = cueAt(kind, time);
  if (!sources) return;
  scheduledCue = { kind, sources, time, token };

  // A freshly created or resumed `latencyHint: 'playback'` context can take
  // ~50-150ms for its hardware output buffer and getOutputTimestamp() to settle.
  // Re-check once after 250ms and only reschedule if the mapped time shifted
  // by more than 4ms. Steady-state phases never schedule this timer.
  const warming = needsPrimingResync || (stamp && stamp.performanceTime > 0 && stamp.contextTime < 0.2);
  if (allowResync && warming && remainingMs > 450) {
    cueResyncTimer = setTimeout(() => {
      cueResyncTimer = 0;
      needsPrimingResync = false;
      if (token !== cueToken || !scheduledCue || scheduledCue.token !== token) return;
      if (!ctx || ctx.state !== 'running') return;
      if (boundaryMs - performance.now() <= 100) return;
      const settled = Math.max(ctx.currentTime, contextTimeFor(ctx, boundaryMs));
      if (Math.abs(settled - scheduledCue.time) <= 0.004) return;
      for (const source of scheduledCue.sources) {
        try { source.stop(); } catch (e) { /* already stopped */ }
      }
      scheduledCue = null;
      const replacement = cueAt(kind, settled);
      if (replacement) scheduledCue = { kind, sources: replacement, time: settled, token };
    }, 250);
    if (cueResyncTimer && typeof cueResyncTimer.unref === 'function') cueResyncTimer.unref();
  } else if (!warming) {
    needsPrimingResync = false;
  }
}

// Schedule just the next boundary on the audio thread. Where supported,
// getOutputTimestamp maps the engine clock to playback at the speakers.
export function scheduleCue(kind, boundaryMs) {
  cancelCue();
  if (mode === 'off' || (mode === 'voice' && kind !== null)) return;
  if (!Number.isFinite(boundaryMs)) return;
  cancelIdleSuspend();
  const c = context();
  if (!c) return;
  const token = cueToken;
  if (c.state === 'running') {
    commitCue(c, kind, boundaryMs, token, true);
    return;
  }
  if (c.state === 'suspended') {
    pendingCue = { kind, boundaryMs, token };
    needsPrimingResync = true;
    const p = c.resume();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        if (!pendingCue || pendingCue.token !== token) return;
        pendingCue = null;
        commitCue(c, kind, boundaryMs, token, true);
      }).catch(() => {});
    }
  }
}

export function phaseCue(kind) {
  // Let a scheduled tone finish. If audio was still unlocking when the
  // phase started, play the cue directly at the boundary instead.
  if (scheduledCue && scheduledCue.kind === kind) {
    clearCueResync();
    scheduledCue = null;
    return;
  }
  cancelCue();
  if (mode === 'off') return;
  cancelIdleSuspend();
  if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
  if (ctx) cueAt(kind, ctx.currentTime);
}

export function completeCue() {
  if (mode === 'off') return;
  cancelIdleSuspend();
  cancelPendingPhase();
  // Duck the pad and let it decay underneath the bell rather than cutting both
  // off at the same instant.
  if (mode === 'ambient' && pad && ctx) {
    if (duckTimer) clearTimeout(duckTimer);
    const target = pad;
    const t = ctx.currentTime;
    clearParam(pad.env.gain, t);
    pad.env.gain.setTargetAtTime(AMBIENT.duckUnderBell, t + 0.001, 0.15);
    duckTimer = setTimeout(() => {
      duckTimer = 0;
      if (pad === target) stopPad();
    }, 400);
  }
  phaseCue(null);
  if (mode !== 'ambient') scheduleIdleSuspend(1400);
}

export function stop() {
  cancelCue();
  cancelPendingPhase();
  stopPad();
  if (!hasActiveAudio()) scheduleIdleSuspend(250);
}

/** Free the hardware when the app is backgrounded; resume on return. */
export function suspend() {
  cancelIdleSuspend();
  cancelCue();
  cancelPendingPhase();
  clearRetiring(true);
  suspendContext();
}

export function resume() {
  if (mode === 'off') return;
  cancelIdleSuspend();
  if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
}
