import { test } from 'node:test';
import assert from 'node:assert/strict';
import { envelopeAt, sampleEnvelope, setMode, unlock, phase, completeCue, stop, suspend } from '../src/audio.js';

const ease = (p) => 0.5 - Math.cos(Math.PI * p) / 2;

test('the pad envelope follows the engine\'s breath easing', () => {
  for (let i = 0; i <= 10; i += 1) {
    const p = i / 10;
    assert.ok(Math.abs(envelopeAt('in', p) - Math.pow(ease(p), 1.6)) < 1e-12, `in ${p}`);
    assert.ok(Math.abs(envelopeAt('out', p) - Math.pow(1 - ease(p), 1.6)) < 1e-12, `out ${p}`);
  }
  assert.equal(envelopeAt('in', 0), 0);
  assert.equal(envelopeAt('in', 1), 1);
  assert.equal(envelopeAt('out', 0), 1);
  assert.equal(envelopeAt('out', 1), 0);
  assert.equal(envelopeAt('hold', 0.3), 1);
  assert.equal(envelopeAt('wait', 0.3), 0);
  assert.equal(envelopeAt('in', -1), 0, 'clamped');
  assert.equal(envelopeAt('in', 2), 1, 'clamped');
});

test('sampleEnvelope spans p0..1 and is monotonic', () => {
  const full = sampleEnvelope('in', 0, 201);
  assert.equal(full.length, 201);
  assert.equal(full[0], 0);
  assert.ok(Math.abs(full[200] - 1) < 1e-6);
  for (let i = 1; i < full.length; i += 1) assert.ok(full[i] >= full[i - 1]);

  const half = sampleEnvelope('out', 0.5, 3);
  assert.ok(Math.abs(half[0] - envelopeAt('out', 0.5)) < 1e-6, 'starts where the seek is');
  assert.ok(Math.abs(half[2]) < 1e-6);
  assert.ok(half instanceof Float32Array);
});

/**
 * Minimal Web Audio mock that enforces the spec rule: scheduling any event
 * inside an active setValueCurveAtTime interval throws NotSupportedError, and
 * cancelScheduledValues(t) only removes events with startTime >= t.
 */
function createStrictAudioContext() {
  class StrictAudioParam {
    constructor() {
      this.value = 0;
      this.curves = [];
    }
    assertNotInCurve(t) {
      for (const c of this.curves) {
        if (t >= c.start && t <= c.end) {
          const err = new Error(`Overlap with curve [${c.start}, ${c.end}] at ${t}`);
          err.name = 'NotSupportedError';
          throw err;
        }
      }
    }
    cancelScheduledValues(t) {
      this.curves = this.curves.filter((c) => c.start < t);
    }
    cancelAndHoldAtTime(t) {
      this.curves = this.curves
        .filter((c) => c.start < t)
        .map((c) => (c.end > t ? { start: c.start, end: t } : c));
    }
    setValueAtTime(v, t) {
      this.assertNotInCurve(t);
      this.value = v;
    }
    linearRampToValueAtTime(v, t) {
      this.assertNotInCurve(t);
      this.value = v;
    }
    exponentialRampToValueAtTime(v, t) {
      this.assertNotInCurve(t);
      this.value = v;
    }
    setTargetAtTime(v, t) {
      this.assertNotInCurve(t);
      this.value = v;
    }
    setValueCurveAtTime(values, start, duration) {
      const end = start + duration;
      for (const c of this.curves) {
        if (start <= c.end && end >= c.start) {
          const err = new Error(`Curve overlap [${start}, ${end}] with [${c.start}, ${c.end}]`);
          err.name = 'NotSupportedError';
          throw err;
        }
      }
      this.curves.push({ start, end });
      this.value = values[values.length - 1];
    }
  }

  let disconnectedCount = 0;
  let stoppedCount = 0;
  let delayCount = 0;
  let convolverCount = 0;
  const tones = [];
  let instance = null;

  class MockAudioContext {
    constructor(options) {
      this.options = options;
      this.sampleRate = 8000;
      this.currentTime = 0;
      this.state = 'running';
      this.destination = {};
      instance = this;
    }
    resume() { this.state = 'running'; return Promise.resolve(); }
    suspend() { this.state = 'suspended'; return Promise.resolve(); }
    createBuffer(channels, length, sampleRate) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return { sampleRate, getChannelData: (ch) => data[ch] };
    }
    createGain() {
      return {
        gain: new StrictAudioParam(),
        connect() {},
        disconnect() { disconnectedCount += 1; }
      };
    }
    createDelay() {
      delayCount += 1;
      return {
        delayTime: new StrictAudioParam(),
        connect() {},
        disconnect() { disconnectedCount += 1; }
      };
    }
    createBiquadFilter() {
      return {
        type: 'lowpass',
        frequency: new StrictAudioParam(),
        Q: new StrictAudioParam(),
        connect() {},
        disconnect() { disconnectedCount += 1; }
      };
    }
    createStereoPanner() {
      return {
        pan: new StrictAudioParam(),
        connect() {},
        disconnect() { disconnectedCount += 1; }
      };
    }
    createConvolver() {
      convolverCount += 1;
      return { buffer: null, connect() {}, disconnect() { disconnectedCount += 1; } };
    }
    createOscillator() {
      return {
        type: 'sine',
        frequency: new StrictAudioParam(),
        detune: new StrictAudioParam(),
        onended: null,
        connect() {},
        start(when) {
          this.startedAt = when;
          tones.push(this);
        },
        stop(when) {
          this.stoppedAt = when ?? instance.currentTime;
          stoppedCount += 1;
        }
      };
    }
    createBufferSource() {
      return {
        buffer: null,
        loop: false,
        connect() {},
        start() {},
        stop() { stoppedCount += 1; }
      };
    }
  }

  return {
    MockAudioContext,
    tones,
    get ctx() { return instance; },
    get disconnectedCount() { return disconnectedCount; },
    get stoppedCount() { return stoppedCount; },
    get delayCount() { return delayCount; },
    get convolverCount() { return convolverCount; }
  };
}

test('unlock skips AudioContext creation when muted and uses playback latencyHint with idle suspend', async () => {
  const prevWindow = globalThis.window;
  const mock = createStrictAudioContext();
  globalThis.window = { AudioContext: mock.MockAudioContext };
  try {
    const audio = await import('../src/audio.js?lazy-context');
    audio.setMode('off');
    audio.unlock();
    assert.equal(mock.ctx, null, 'AudioContext is not created while sound is off');

    audio.setMode('chime');
    audio.unlock();
    assert.ok(mock.ctx, 'AudioContext created once sound mode is enabled');
    assert.deepEqual(mock.ctx.options, { latencyHint: 'playback' });
    assert.equal(mock.ctx.state, 'running');

    audio.setMode('off');
    assert.equal(mock.ctx.state, 'suspended', 'AudioContext suspends immediately when muted');

    audio.setMode('chime');
    audio.unlock();
    assert.equal(mock.ctx.state, 'running');
    audio.stop();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(mock.ctx.state, 'suspended', 'AudioContext suspends after idle pause/stop');
  } finally {
    globalThis.window = prevWindow;
  }
});

test('bells use the playback deadline and are cancelled or replaced on pause and resume', async t => {
  const prevWindow = globalThis.window;
  const mock = createStrictAudioContext();
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  globalThis.window = { AudioContext: mock.MockAudioContext };
  try {
    // Use a fresh module so the cached AudioContext belongs to this clock.
    const audio = await import('../src/audio.js?cue-timing');
    audio.setMode('chime');
    audio.unlock();
    mock.ctx.currentTime = 2.05;
    mock.ctx.getOutputTimestamp = () => ({ contextTime: 2, performanceTime: 1000 });
    audio.scheduleCue('hold', 5000);
    assert.equal(mock.tones[0].startedAt, 6);
    mock.ctx.currentTime = 4;
    audio.stop();
    assert.equal(mock.tones[0].stoppedAt, 4);

    now = 8000;
    mock.ctx.currentTime = 9;
    audio.scheduleCue('hold', 10000);
    assert.equal(mock.tones[1].startedAt, 11);
    now = 10000;
    mock.ctx.currentTime = 11.05;
    audio.phaseCue('hold');
    assert.equal(mock.tones.length, 2, 'no duplicate at the phase callback');

    audio.setMode('ambient');
    audio.scheduleCue('out', 14500);
    assert.equal(mock.tones[2].startedAt, 15.5);
    assert.equal(mock.tones[2].frequency.value, 392);
    await audio.suspend();
    assert.equal(mock.tones[2].stoppedAt, 11.05);

    await mock.ctx.resume();
    now = 12000; // The old output timestamp still includes the suspended interval.
    audio.scheduleCue(null, 18000);
    audio.completeCue();
    assert.deepEqual(mock.tones.slice(3).map(tone => tone.startedAt), [17.05, 17.05]);
  } finally {
    globalThis.window = prevWindow;
  }
});

test('ambient phase transitions use lightweight delay-line room and handle clock skew safely', async () => {
  const prevWindow = globalThis.window;
  const mock = createStrictAudioContext();
  globalThis.window = { AudioContext: mock.MockAudioContext };

  try {
    setMode('ambient');
    unlock();

    // Start an inhale curve [0.051, 3.99] on ctx.currentTime = 0.
    phase('in', 4, 0, false);
    assert.equal(mock.delayCount, 4, 'ambient room uses 4 lightweight delay lines');
    assert.equal(mock.convolverCount, 0, 'heavy FFT ConvolverNode is no longer constructed');

    // Simulate clock skew: engine enters Hold when ctx.currentTime is only 3.8s
    // (still inside the active inhale curve!).
    mock.ctx.currentTime = 3.8;
    assert.doesNotThrow(() => phase('hold', 4, 0, true));

    // Coherent-style direct in -> out transition overlapping an active curve.
    mock.ctx.currentTime = 5.0;
    phase('in', 4, 0, false);
    mock.ctx.currentTime = 7.5;
    assert.doesNotThrow(() => phase('out', 4, 0, true));

    // Stopping while already suspended disconnects immediately rather than
    // leaving a retiring graph waiting on a frozen clock.
    const beforeDisconnect = mock.disconnectedCount;
    const beforeStop = mock.stoppedCount;
    await suspend();
    stop();
    assert.ok(mock.stoppedCount > beforeStop, 'oscillators stopped immediately while suspended');
    assert.ok(mock.disconnectedCount > beforeDisconnect, 'pad graph disconnected immediately');

    // completeCue() followed immediately by a restart does not let a stale
    // 400ms duck timer tear down the new pad.
    mock.ctx.state = 'running';
    mock.ctx.currentTime = 10.0;
    phase('in', 4, 0, false);
    completeCue();
    // Simulate quick "Go again": stop old pad? Even if new phase starts right
    // after completeCue, stop() + phase() clears duckTimer.
    stop();
    phase('in', 4, 0, false);
    const stopsAfterRestart = mock.stoppedCount;
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(mock.stoppedCount, stopsAfterRestart, 'stale duck timer did not kill restarted pad');
  } finally {
    await suspend();
    setMode('off');
    stop();
    globalThis.window = prevWindow;
  }
});

test('scheduleCue survives async AudioContext.resume after idle suspend and wakes voice mode for completion bell', async (t) => {
  const prevWindow = globalThis.window;
  const mock = createStrictAudioContext();
  let now = 5000;
  t.mock.method(performance, 'now', () => now);
  let resolveResume = null;
  class SuspendedAudioContext extends mock.MockAudioContext {
    constructor(opts) {
      super(opts);
      this.state = 'suspended';
      this.currentTime = 2.09;
    }
    resume() {
      return new Promise((res) => {
        resolveResume = () => {
          this.state = 'running';
          res();
        };
      });
    }
    getOutputTimestamp() {
      return { contextTime: 2.0, performanceTime: now };
    }
  }
  globalThis.window = { AudioContext: SuspendedAudioContext };
  try {
    const audio = await import('../src/audio.js?async-resume-cue');
    audio.setMode('chime');
    audio.unlock();
    // Phase boundary scheduled while resume() is still pending (e.g. Resume after pause or iOS Start).
    audio.scheduleCue('hold', 9000);
    assert.equal(mock.tones.length, 0, 'waits for context to become running');

    now = 5020;
    mock.ctx.currentTime = 2.11;
    resolveResume();
    await Promise.resolve();
    assert.equal(mock.tones.length, 1, 'schedules cue once resume() completes instead of dropping it');
    assert.ok(Math.abs(mock.tones[0].startedAt - 5.98) < 1e-6, 'maps boundary using output timestamp');

    // Stopping while resume() is still pending cancels the deferred cue cleanly.
    mock.ctx.state = 'suspended';
    audio.scheduleCue('out', 13000);
    audio.stop();
    resolveResume();
    await Promise.resolve();
    assert.equal(mock.tones.length, 1, 'cancelled pending cue does not fire after resume');

    // Voice mode wakes a suspended context when the final phase schedules the completion bell.
    audio.setMode('voice');
    mock.ctx.state = 'suspended';
    audio.scheduleCue(null, 15000);
    resolveResume();
    await Promise.resolve();
    assert.equal(mock.tones.length, 3, 'two completion bell oscillators scheduled on final phase');
    audio.stop();
  } finally {
    globalThis.window = prevWindow;
  }
});

test('scheduleCue resyncs once when a freshly started playback context shifts its output timestamp', async (t) => {
  const prevWindow = globalThis.window;
  const mock = createStrictAudioContext();
  let now = 1000;
  let stamp = { contextTime: 0.001, performanceTime: 1000 };
  t.mock.method(performance, 'now', () => now);
  class PrimingAudioContext extends mock.MockAudioContext {
    constructor(opts) {
      super(opts);
      this.currentTime = 0.05;
    }
    getOutputTimestamp() {
      return stamp;
    }
  }
  globalThis.window = { AudioContext: PrimingAudioContext };
  try {
    const audio = await import('../src/audio.js?priming-resync');
    audio.setMode('chime');
    audio.unlock();
    audio.scheduleCue('hold', 5000);
    assert.equal(mock.tones.length, 1);
    assert.ok(Math.abs(mock.tones[0].startedAt - 4.001) < 1e-6);

    // Simulate playback output buffer settling 48ms deeper once audio renders.
    now = 1250;
    mock.ctx.currentTime = 0.30;
    stamp = { contextTime: 0.203, performanceTime: 1250 };
    await new Promise((resolve) => setTimeout(resolve, 290));

    assert.equal(mock.tones.length, 2, 'resync replaced shifted oscillator once');
    assert.equal(mock.tones[0].stoppedAt, 0.30, 'original shifted tone was cancelled');
    assert.ok(Math.abs(mock.tones[1].startedAt - 3.953) < 1e-6, 'replacement tone uses settled output timestamp');

    // Steady-state next phase does not trigger another resync.
    now = 5000;
    mock.ctx.currentTime = 4.05;
    stamp = { contextTime: 3.953, performanceTime: 5000 };
    audio.phaseCue('hold');
    audio.scheduleCue('out', 9000);
    await new Promise((resolve) => setTimeout(resolve, 290));
    assert.equal(mock.tones.length, 3, 'no extra replacement in steady state');
    audio.stop();
  } finally {
    globalThis.window = prevWindow;
  }
});

test('ambient phase curves align with output latency and defer until async resume completes', async (t) => {
  const prevWindow = globalThis.window;
  const mock = createStrictAudioContext();
  let now = 4000;
  let resolveResume = null;
  const scheduledCurves = [];
  t.mock.method(performance, 'now', () => now);
  class LatencyAudioContext extends mock.MockAudioContext {
    constructor(opts) {
      super(opts);
      this.state = 'suspended';
      this.currentTime = 4.095;
    }
    resume() {
      return new Promise((res) => {
        resolveResume = () => {
          this.state = 'running';
          res();
        };
      });
    }
    getOutputTimestamp() {
      return { contextTime: 4.0, performanceTime: now };
    }
    createGain() {
      const g = super.createGain();
      const orig = g.gain.setValueCurveAtTime.bind(g.gain);
      g.gain.setValueCurveAtTime = (values, start, duration) => {
        scheduledCurves.push({ start, duration, end: start + duration });
        return orig(values, start, duration);
      };
      return g;
    }
  }
  globalThis.window = { AudioContext: LatencyAudioContext };
  try {
    const audio = await import('../src/audio.js?ambient-latency-sync');
    audio.setMode('ambient');
    audio.phase('in', 4, 0, false, 4000);
    assert.equal(scheduledCurves.length, 0, 'waits until AudioContext resumes');

    now = 4020;
    mock.ctx.currentTime = 4.115;
    resolveResume();
    await Promise.resolve();
    assert.ok(scheduledCurves.length > 0, 'schedules curve once running');
    // Boundary at performance.now() = 8000 maps to ctxTime = 7.980; curve ends 10ms before (7.970).
    assert.ok(Math.abs(scheduledCurves[0].end - 7.97) < 0.002, `expected curve end ~7.97, got ${scheduledCurves[0].end}`);
    audio.stop();
  } finally {
    globalThis.window = prevWindow;
  }
});
