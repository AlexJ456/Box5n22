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
  let instance = null;

  class MockAudioContext {
    constructor() {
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
      return { pan: new StrictAudioParam(), connect() {}, disconnect() {} };
    }
    createConvolver() {
      return { buffer: null, connect() {}, disconnect() { disconnectedCount += 1; } };
    }
    createOscillator() {
      return {
        type: 'sine',
        frequency: new StrictAudioParam(),
        detune: new StrictAudioParam(),
        onended: null,
        connect() {},
        start() {},
        stop() { stoppedCount += 1; }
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
    get ctx() { return instance; },
    get disconnectedCount() { return disconnectedCount; },
    get stoppedCount() { return stoppedCount; }
  };
}

test('ambient phase transitions do not throw NotSupportedError when ctx.currentTime lags behind a curve', async () => {
  const prevWindow = globalThis.window;
  const mock = createStrictAudioContext();
  globalThis.window = { AudioContext: mock.MockAudioContext };

  try {
    setMode('ambient');
    unlock();

    // Start an inhale curve [0.051, 3.99] on ctx.currentTime = 0.
    phase('in', 4, 0, false);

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
