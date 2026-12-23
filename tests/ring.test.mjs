import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRing } from '../src/ui/ring.js';

/**
 * Minimal DOM + Web Animations mock so createRing() can be exercised directly
 * in Node without a browser, recording every animate() call and lifecycle call.
 */
function createMockDom() {
  const animations = [];

  class MockNode {
    constructor(tag) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.textContent = '';
      this.hidden = false;
      this.dataset = {};
      this.attrs = new Map();
      this.children = [];
      this.animations = [];
      this.style = {
        setProperty() {}
      };
    }

    setAttribute(key, value) {
      this.attrs.set(key, String(value));
    }

    append(...nodes) {
      for (const n of nodes) this.children.push(n);
    }

    animate(keyframes, options) {
      const anim = {
        node: this,
        className: this.className,
        keyframes,
        options,
        paused: false,
        cancelled: false,
        pause() { this.paused = true; },
        play() { this.paused = false; },
        cancel() { this.cancelled = true; }
      };
      this.animations.push(anim);
      animations.push(anim);
      return anim;
    }
  }

  const rootClasses = new Set();
  const mockDocument = {
    documentElement: {
      classList: {
        add: (c) => rootClasses.add(c),
        remove: (c) => rootClasses.delete(c),
        contains: (c) => rootClasses.has(c)
      }
    },
    createElement: (tag) => new MockNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) })
  };

  return { mockDocument, animations };
}

function withMockDom(fn) {
  const prevDocument = globalThis.document;
  const env = createMockDom();
  globalThis.document = env.mockDocument;
  try {
    return fn(env);
  } finally {
    globalThis.document = prevDocument;
  }
}

const activeOf = (animations, className) =>
  animations.filter((a) => !a.cancelled && a.className === className);

test('equal phases loop through all four corners without replacing animations', () => {
  withMockDom(({ animations }) => {
    const ring = createRing({ square: true, equalPhases: true, phased: true, showCountdown: true });
    ring.setPhase('in', 4000, 0, false, 0, { sampledAtMs: 123 });
    const [orb] = activeOf(animations, 'ring__orb');
    const [glow] = activeOf(animations, 'ring__glow');
    const [tracer] = activeOf(animations, 'ring__tracer-pos');
    for (const anim of [orb, glow, tracer]) {
      assert.equal(anim.options.duration, 16000);
      assert.equal(anim.options.iterations, Infinity);
      assert.equal(anim.options.easing, 'linear');
    }
    assert.deepEqual(tracer.keyframes.transform, [
      'translate(0%, 100%)', 'translate(0%, 0%)', 'translate(100%, 0%)',
      'translate(100%, 100%)', 'translate(0%, 100%)'
    ]);
    assert.deepEqual(orb.keyframes.transform, [
      'scale(0.46)', 'scale(1)', 'scale(1)', 'scale(0.46)', 'scale(0.46)'
    ]);
    assert.deepEqual(orb.keyframes.opacity, [0.62, 1, 1, 0.62, 0.62]);
    assert.deepEqual(glow.keyframes.opacity, [0.35, 1, 1, 0.35, 0.35]);

    for (const [index, kind] of [[1, 'hold'], [2, 'out'], [3, 'wait'], [0, 'in']]) {
      ring.setPhase(kind, 4000, 500, false, index, { sampledAtMs: 10000 });
      assert.equal(ring.el.dataset.phase, kind);
    }
    assert.equal(animations.length, 5);
    assert.ok(animations.every(anim => !anim.cancelled));
    assert.ok(animations.every(anim => anim.startTime === 123));
    ring.destroy();
    assert.ok(animations.every(anim => anim.cancelled));
  });
});

test('the original swell starts at the first completed inhale and repeats every side', () => {
  withMockDom(({ animations }) => {
    const ring = createRing({ square: true, equalPhases: true });
    for (const duration of [3000, 3500, 4000, 5000, 6000, 10000]) {
      ring.setPhase('in', duration, 0, false, 0, { sampledAtMs: 100, opening: true });
      const [tracer] = activeOf(animations, 'ring__tracer-pos');
      const [dot] = activeOf(animations, 'ring__tracer-dot');
      const [halo] = activeOf(animations, 'ring__tracer-pulse');
      for (const pulse of [dot, halo]) {
        assert.equal(pulse.startTime, tracer.startTime);
        assert.equal(pulse.options.delay, duration);
        assert.equal(pulse.options.duration * 4, tracer.options.duration);
        assert.equal(pulse.options.iterations, Infinity);
        assert.equal(pulse.keyframes.at(-2).offset, 600 / duration);
      }
      assert.deepEqual(dot.keyframes.map(frame => frame.transform), ['scale(1)', 'scale(1.8)', 'scale(1)', 'scale(1)']);
      assert.ok(Math.abs(dot.keyframes[1].offset * duration - 116.48) < 0.01);
      assert.deepEqual(halo.keyframes.map(frame => frame.opacity), [0.9, 0, 0]);
    }
    ring.destroy();
  });
});

test('square loop seeks on resume, changes speed on a ladder and respects reduced motion', () => {
  withMockDom(({ animations, mockDocument }) => {
    const ring = createRing({ square: true, equalPhases: true, showCountdown: false });
    ring.setPhase('in', 3000, 0, false, 0, { opening: true });
    ring.setPhase('in', 3000, 200, true, 0, { opening: true });
    const frozen = animations.filter(anim => !anim.cancelled);
    assert.ok(frozen.every(anim => anim.paused && anim.currentTime === 0));
    ring.setPhase('in', 3000, 200, false, 0, { resync: true, sampledAtMs: 4500, opening: true });
    const [pulse] = activeOf(animations, 'ring__tracer-pulse');
    assert.equal(pulse.paused, false);
    assert.equal(pulse.options.delay, 2800);
    assert.equal(pulse.startTime, 4500);

    // Catch up after skipping a phase without replaying the corner pulse.
    ring.setPhase('out', 3000, 250, false, 2, { resync: true, sampledAtMs: 10550 });
    const resumed = animations.filter(anim => !anim.cancelled && anim.options.iterations === Infinity);
    assert.equal(resumed.length, 5);
    assert.ok(resumed.every(anim => anim.startTime === 10550));
    assert.ok(resumed.every(anim => !anim.paused && anim.options.iterationStart * anim.options.duration % 3000 === 250));
    assert.equal(activeOf(animations, 'ring__tracer-pos')[0].options.iterationStart, 6250 / 12000);

    ring.setPhase('in', 3500, 10, false, 0);
    assert.ok(resumed.every(anim => anim.cancelled));
    const [tracer] = activeOf(animations, 'ring__tracer-pos');
    assert.equal(tracer.options.duration, 14000);
    assert.equal(tracer.options.iterationStart, 10 / 14000);

    mockDocument.documentElement.classList.add('reduce-motion');
    ring.setPhase('hold', 3500, 0, false, 1);
    const [orb] = activeOf(animations, 'ring__orb');
    assert.equal(orb.options.iterationStart, 0.25);
    assert.deepEqual(orb.keyframes.transform, Array(5).fill('scale(0.86)'));
    assert.deepEqual(orb.keyframes.opacity, [0.35, 1, 1, 0.35, 0.35]);
    assert.equal(activeOf(animations, 'ring__glow').length, 0);
    ring.destroy();
  });
});

test('pausing on any side pins every layer to the same phase position used on resume', () => {
  withMockDom(({ animations }) => {
    const ring = createRing({ square: true, equalPhases: true });
    ring.setPhase('in', 4000, 0, false, 0, { opening: true });
    for (const [index, kind] of ['in', 'hold', 'out', 'wait'].entries()) {
      ring.setPhase(kind, 4000, 310, true, index);
      const paused = animations.filter(anim => !anim.cancelled);
      assert.equal(paused.length, 5);
      assert.ok(paused.every(anim => anim.paused && anim.currentTime === 0));
      const [tracer] = activeOf(animations, 'ring__tracer-pos');
      assert.equal(tracer.options.iterationStart, (4000 * index + 310) / 16000);
      assert.equal(activeOf(animations, 'ring__tracer-dot')[0].options.iterationStart, 310 / 4000);
      ring.setPhase(kind, 4000, 310, false, index, { resync: true, sampledAtMs: 80000 });
      const resumed = animations.filter(anim => !anim.cancelled);
      assert.deepEqual(resumed.map(a => a.options), paused.map(a => a.options));
      assert.ok(resumed.every(anim => anim.startTime === 80000));
    }
    ring.destroy();
  });
});

test('square guide syncs inner box, glow, and tracer dot with linear easing on inhale and exhale', () => {
  withMockDom(({ animations }) => {
    const ring = createRing({ showCountdown: true, square: true });

    // Inhale (index 0): bottom-left -> top-left, inner box grows 0.46 -> 1.
    ring.setPhase('in', 4000, 0, false, 0);
    const [orbIn] = activeOf(animations, 'ring__orb');
    const [glowIn] = activeOf(animations, 'ring__glow');
    const [dotIn] = activeOf(animations, 'ring__tracer-pos');

    assert.equal(orbIn.options.easing, 'linear');
    assert.equal(glowIn.options.easing, 'linear');
    assert.equal(dotIn.options.easing, 'linear');
    assert.equal(orbIn.options.duration, 4000);
    assert.equal(glowIn.options.duration, 4000);
    assert.equal(dotIn.options.duration, 4000);
    assert.equal(orbIn.options.delay, 0);
    assert.equal(glowIn.options.delay, 0);
    assert.equal(dotIn.options.delay, 0);
    assert.equal(orbIn.options.fill, 'both');
    assert.deepEqual(orbIn.keyframes.transform, ['scale(0.46)', 'scale(1)']);
    assert.deepEqual(dotIn.keyframes.transform, ['translate(0%, 100%)', 'translate(0%, 0%)']);

    // Exhale (index 2): top-right -> bottom-right, inner box shrinks 1 -> 0.46.
    ring.setPhase('out', 10000, 0, false, 2);
    assert.equal(orbIn.cancelled, true, 'previous inhale animation is cancelled');
    assert.equal(glowIn.cancelled, true);
    assert.equal(dotIn.cancelled, true);

    const [orbOut] = activeOf(animations, 'ring__orb');
    const [glowOut] = activeOf(animations, 'ring__glow');
    const [dotOut] = activeOf(animations, 'ring__tracer-pos');

    assert.equal(orbOut.options.easing, 'linear');
    assert.equal(glowOut.options.easing, 'linear');
    assert.equal(dotOut.options.easing, 'linear');
    assert.equal(orbOut.options.duration, 10000);
    assert.equal(glowOut.options.duration, 10000);
    assert.equal(dotOut.options.duration, 10000);
    assert.deepEqual(orbOut.keyframes.transform, ['scale(1)', 'scale(0.46)']);
    assert.deepEqual(dotOut.keyframes.transform, ['translate(100%, 0%)', 'translate(100%, 100%)']);

    ring.destroy();
  });
});

test('square guide holds inner box static on hold/wait without dead WAAPI animations while tracer dot runs linear', () => {
  withMockDom(({ animations }) => {
    const ring = createRing({ showCountdown: false, square: true });
    const orbNode = ring.el.children.find((n) => n.className === 'ring__orb');
    const glowNode = ring.el.children.find((n) => n.className === 'ring__glow');

    ring.setPhase('hold', 4000, 0, false, 1);
    const [dotHold] = activeOf(animations, 'ring__tracer-pos');

    assert.equal(activeOf(animations, 'ring__orb').length, 0);
    assert.equal(activeOf(animations, 'ring__glow').length, 0);
    assert.equal(orbNode.style.transform, 'scale(1)');
    assert.equal(orbNode.style.opacity, '1');
    assert.equal(glowNode.style.transform, 'scale(1)');
    assert.equal(glowNode.style.opacity, '1');
    assert.equal(dotHold.options.easing, 'linear');
    assert.equal(dotHold.options.duration, 4000);
    assert.deepEqual(dotHold.keyframes.transform, ['translate(0%, 0%)', 'translate(100%, 0%)']);

    ring.setPhase('wait', 4000, 0, false, 3);
    const [dotWait] = activeOf(animations, 'ring__tracer-pos');

    assert.equal(activeOf(animations, 'ring__orb').length, 0);
    assert.equal(orbNode.style.transform, 'scale(0.46)');
    assert.equal(orbNode.style.opacity, '0.62');
    assert.equal(glowNode.style.transform, 'scale(0.7)');
    assert.equal(glowNode.style.opacity, '0.35');
    assert.equal(dotWait.options.easing, 'linear');
    assert.deepEqual(dotWait.keyframes.transform, ['translate(100%, 100%)', 'translate(0%, 100%)']);

    // Resuming a moving phase clears inline hold styles.
    ring.setPhase('in', 4000, 0, false, 0);
    assert.equal(orbNode.style.transform, '');
    assert.equal(orbNode.style.opacity, '');

    ring.destroy();
  });
});

test('square guide mid-phase seek and reduced motion keep animations aligned', () => {
  withMockDom(({ mockDocument, animations }) => {
    const ring = createRing({ showCountdown: true, square: true });

    // Mid-phase resume at 1500ms into a 4000ms inhale.
    ring.setPhase('in', 4000, 1500, false, 0);
    const [orb] = activeOf(animations, 'ring__orb');
    const [glow] = activeOf(animations, 'ring__glow');
    const [dot] = activeOf(animations, 'ring__tracer-pos');

    assert.equal(orb.options.delay, -1500);
    assert.equal(glow.options.delay, -1500);
    assert.equal(dot.options.delay, -1500);
    assert.equal(orb.options.easing, 'linear');
    assert.equal(dot.options.easing, 'linear');

    // Reduced motion holds scale fixed and fades opacity linearly in sync with the dot.
    mockDocument.documentElement.classList.add('reduce-motion');
    ring.setPhase('out', 4000, 500, false, 2);
    const [orbReduced] = activeOf(animations, 'ring__orb');
    const glowReduced = activeOf(animations, 'ring__glow');
    const [dotReduced] = activeOf(animations, 'ring__tracer-pos');

    assert.equal(orbReduced.options.easing, 'linear');
    assert.equal(orbReduced.options.delay, -500);
    assert.deepEqual(orbReduced.keyframes.transform, ['scale(0.86)', 'scale(0.86)']);
    assert.deepEqual(orbReduced.keyframes.opacity, [1, 0.35]);
    assert.equal(glowReduced.length, 0, 'glow is not animated under reduced motion');
    assert.equal(dotReduced.options.easing, 'linear');
    assert.equal(dotReduced.options.delay, -500);

    ring.destroy();
  });
});

test('orb guide preserves ease-in-out-sine on orb and glow and splits arc halves to avoid idle animation', () => {
  withMockDom(({ animations }) => {
    const ring = createRing({ showCountdown: true, square: false });

    ring.setPhase('in', 5000, 0, false, 0);
    const [orb] = activeOf(animations, 'ring__orb');
    const [glow] = activeOf(animations, 'ring__glow');
    const arcs = activeOf(animations, 'ring__arc-fill');

    assert.equal(orb.options.easing, 'cubic-bezier(0.37, 0, 0.63, 1)');
    assert.equal(glow.options.easing, 'cubic-bezier(0.37, 0, 0.63, 1)');
    assert.deepEqual(glow.keyframes.transform, ['scale(0.7)', 'scale(1)']);
    assert.equal(arcs.length, 2);
    assert.equal(arcs[0].options.duration, 2500);
    assert.equal(arcs[0].options.delay, 0);
    assert.equal(arcs[0].options.easing, 'linear');
    assert.equal(arcs[1].options.duration, 2500);
    assert.equal(arcs[1].options.delay, 2500);
    assert.equal(arcs[1].options.easing, 'linear');

    // Seeking past the midpoint pins the right half statically and only animates the left half.
    ring.setPhase('out', 5000, 3000, false, 1);
    const [orbOut] = activeOf(animations, 'ring__orb');
    const [glowOut] = activeOf(animations, 'ring__glow');
    const arcsSecondHalf = activeOf(animations, 'ring__arc-fill');
    assert.equal(orbOut.options.easing, 'cubic-bezier(0.37, 0, 0.63, 1)');
    assert.equal(glowOut.options.easing, 'cubic-bezier(0.37, 0, 0.63, 1)');
    assert.equal(orbOut.options.delay, -3000);
    assert.equal(arcsSecondHalf.length, 1);
    assert.equal(arcsSecondHalf[0].options.duration, 2500);
    assert.equal(arcsSecondHalf[0].options.delay, -500);

    ring.destroy();
  });
});

test('orb guide anchors orb, glow, and arc animations to sampledAtMs so phases are never cut short', () => {
  withMockDom(({ animations }) => {
    const ring = createRing({ showCountdown: true, square: false });

    ring.setPhase('in', 4000, 12, false, 0, { sampledAtMs: 5012, opening: true });
    const firstHalf = animations.filter((a) => !a.cancelled);
    assert.equal(firstHalf.length, 4);
    assert.ok(firstHalf.every((a) => a.startTime === 5012));

    ring.setPhase('out', 4000, 2500, false, 2, { sampledAtMs: 11500 });
    const secondHalf = animations.filter((a) => !a.cancelled);
    assert.equal(secondHalf.length, 3, 'right arc rests statically past midpoint');
    assert.ok(secondHalf.every((a) => a.startTime === 11500));

    ring.setPhase('out', 4000, 2500, true, 2, { sampledAtMs: 11500 });
    const paused = animations.filter((a) => !a.cancelled);
    assert.ok(paused.every((a) => a.paused && a.currentTime === 0 && a.startTime === undefined));

    ring.destroy();
  });
});
