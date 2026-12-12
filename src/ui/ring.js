/**
 * The breathing guide.
 *
 * A fixed outer ring carries a hairline arc showing progress through the current
 * phase; an inner orb scales with the breath itself. The whole guide is one
 * colour: which phase you are in is carried by the shape, not the hue — the orb
 * grows through an inhale and shrinks through an exhale, and holds at full or at
 * empty for the two still phases. How full the lungs are is carried by light,
 * the orb and glow brightening toward the top of the breath.
 *
 * Animate transform and opacity so the compositor can keep moving even when
 * the main thread is busy. For square guides with equal phase durations, a
 * single timeline spans all four sides. The dot can turn a corner without
 * waiting for a timer callback, particularly useful in iPhone Low Power Mode.
 *
 * Two things used to break that rule, and Low Power Mode made both visible:
 *
 *   The arc was an SVG circle animating `stroke-dashoffset`, which is not a
 *   compositor property, so the whole ring layer was repainted every frame. It
 *   is now two half-circle clips each holding a rotating bordered circle — the
 *   classic CSS progress ring — so the sweep is two `rotate()` animations.
 *
 *   The colour was a custom property rewritten from a timer ten times a second,
 *   and every write re-rasterised the orb's and glow's gradients. That became a
 *   per-phase crossfade between two pre-coloured layers, and then went away
 *   altogether: phase is no longer encoded as colour, so there is nothing left
 *   to repaint. The stylesheet names one colour and nothing here ever writes it.
 *
 * Colour came back once, as an opt-in (settings.phaseColours): `setPhase`
 * writes the phase kind to `data-phase` and the stylesheet switches `--c`
 * cleanly at the boundary (one paint of the gradients rather than a per-frame
 * custom-property transition), while smoothly transitioning the lightweight
 * labels and track border. With the option off it costs nothing at all.
 *
 * Seeking via a negative animation `delay` is what lets the session catch up
 * exactly after a pause or a spell in the background while keeping animations
 * aligned on the compositor's start timestamp.
 */

import { el } from '../dom.js';

/* Scale and fade limits. */
const ORB = [0.46, 1];
const GLOW = [0.7, 1];
const FADE = [0.35, 1];
/**
 * The orb fades far less than the glow does. The glow is a diffuse wash and can
 * be taken almost to nothing, but the orb carries the hairline edge that draws
 * the shape, and that edge is scaled down to 0.46 at the bottom of a breath —
 * under half a CSS pixel. Multiply a deep fade into that, and again into the
 * brightness veil at its 0.15 floor, and the outline shimmers and drops out.
 * Both ranges end at 1, so the top of the breath is unchanged either way; only
 * the empty end darkens.
 */
const ORB_FADE = [0.62, 1];
/** The square guide's phase-change pulse: the dot swells, a ring bursts off it. */
const PULSE_MS = 600;

/** Reduced motion holds the orb at a middling size and breathes with light. */
const REDUCED_SCALE = 0.86;

/**
 * How full the lungs are at the start and end of each kind of phase. The engine
 * eases between them with `0.5 - cos(πp)/2`; this is the standard
 * ease-in-out-sine, which tracks that cosine to within half a percent.
 */
const FULLNESS = { in: [0, 1], out: [1, 0], hold: [1, 1], wait: [0, 0] };
const BREATH_EASE = 'cubic-bezier(0.37, 0, 0.63, 1)';

/**
 * Arc sweep. Each half-ring is a circle with only its top and right borders
 * coloured, which is the 180° from 45° before twelve o'clock round to 45° past
 * six. Rotated by 45° it fills the right half exactly; rotated 180° further
 * back it sits wholly in the left half, where the right clip cannot see it.
 * The right half sweeps during the first half of the phase and then holds; the
 * left half waits and then sweeps. Linear, because the arc reports time.
 */
const ARC_OFFSETS = [0, 0.5, 1];
const ARC_RIGHT = ['rotate(-135deg)', 'rotate(45deg)', 'rotate(45deg)'];
const ARC_LEFT = ['rotate(45deg)', 'rotate(45deg)', 'rotate(225deg)'];

/**
 * The square guide: a dot travelling one side of a square per phase,
 * clockwise from the bottom-left — inhale up the left, hold along the top,
 * exhale down the right, wait back along the bottom. The dot is carried by a
 * single full-size box animated with `translate(x%, y%)`, so 100% is exactly
 * the side of the square at any size and the travel stays one compositor
 * transform.
 *
 * The corners are sharp right angles, so each phase is one straight side from
 * corner to corner and the dot lands on a corner exactly at the phase boundary
 * — the moment a new phase starts is unambiguous. (They used to be rounded,
 * with the boundary at the middle of each curve, which blurred it.)
 */

// The last frame closes the loop. Repeated fullness values keep the inner
// square and glow still while the dot travels across the top and bottom.
const SQUARE_PATH = [
  'translate(0%, 100%)',
  'translate(0%, 0%)',
  'translate(100%, 0%)',
  'translate(100%, 100%)',
  'translate(0%, 100%)'
];
const SQUARE_FULLNESS = [0, 1, 1, 0, 0];
const SIDES = [0, 1, 2, 3].map(i => SQUARE_PATH.slice(i, i + 2));

function breathFrames(fullness, scale, fade) {
  return {
    transform: fullness.map(level => `scale(${scale[level]})`),
    opacity: fullness.map(level => fade[level])
  };
}

/**
 * @param {object}  options
 * @param {boolean} options.showCountdown
 * @param {boolean} [options.square]  the square guide; only meaningful for a
 *   four-phase pattern, which the caller decides
 * @param {boolean} [options.equalPhases]  all four sides take the same time
 * @param {boolean} [options.phased]  a colour per phase, from the stylesheet
 * @param {string}  [options.initialPhase]  initial phase kind so phased mode
 *   starts in its first colour without flashing on turn 1
 */
export function createRing({
  showCountdown, square = false, equalPhases = false, phased = false, initialPhase = null
}) {
  const loopSquare = square && equalPhases;
  const glow = el('div', { class: 'ring__glow' });

  const track = el('div', { class: 'ring__track' });

  const arcRight = el('div', { class: 'ring__arc-fill' });
  const arcLeft = el('div', { class: 'ring__arc-fill' });
  const arc = square
    ? null
    : el('div', { class: 'ring__arc' }, [
      el('div', { class: 'ring__arc-half ring__arc-half--r' }, [arcRight]),
      el('div', { class: 'ring__arc-half ring__arc-half--l' }, [arcLeft])
    ]);

  const orb = el('div', { class: 'ring__orb' });

  const dot = el('div', { class: 'ring__tracer-dot' });
  const halo = el('div', { class: 'ring__tracer-pulse' });
  const tracerPos = el('div', { class: 'ring__tracer-pos' }, [halo, dot]);
  const tracer = square ? el('div', { class: 'ring__tracer' }, [tracerPos]) : null;

  const phaseText = el('div', { class: 'ring__phase', 'aria-live': 'polite' });
  const countText = el('div', { class: 'ring__count' });
  countText.hidden = !showCountdown;

  const classes = ['ring'];
  if (square) classes.push('ring--square');
  if (phased) classes.push('ring--phased');
  const root = el(
    'div',
    { class: classes.join(' '), role: 'region', 'aria-label': 'Breathing guide' },
    [
      glow,
      track,
      square ? tracer : arc,
      orb,
      el('div', { class: 'ring__label' }, [phaseText, countText])
    ]
  );
  if (phased && initialPhase) root.dataset.phase = initialPhase;

  // Cached so we only touch the DOM when the rendered value actually changes.
  let lastPhase = '';
  let lastCount = '';

  let running = [];
  let cycle = null;
  // Kept apart from `running`: a phase seek cancels those, and must not cut a
  // pulse short.
  let pulses = [];

  /**
   * Start a compositor animation seeked to `seekMs` via a negative delay rather
   * than mutating `currentTime` right after `animate()`. Keeping the animation
   * in its pending-play state lets the compositor align every animation created
   * in the same turn onto one start timestamp.
   */
  function play(list, node, keyframes, durationMs, seekMs, easing, iterations = 1) {
    const clamped = Math.min(Math.max(seekMs, 0), durationMs);
    const anim = node.animate(keyframes, {
      duration: durationMs,
      delay: clamped ? -clamped : 0,
      easing,
      iterations,
      fill: 'both'
    });
    list.push(anim);
    return anim;
  }

  /** Hold a static phase (hold / wait) at a fixed transform & opacity without ticking. */
  function hold(list, node, frame) {
    const anim = node.animate([frame, frame], { duration: 1, fill: 'both' });
    list.push(anim);
    return anim;
  }

  function setPaused(paused) {
    if (paused) cycle = null;
    for (const anim of running) {
      if (paused) anim.pause();
      else anim.play();
    }
    for (const anim of pulses) {
      if (anim.playState === 'finished') continue;
      if (paused) anim.pause();
      else anim.play();
    }
  }

  return {
    el: root,

    setPhaseName(name) {
      if (name === lastPhase) return;
      lastPhase = name;
      phaseText.textContent = name;
    },

    setCountdown(text) {
      if (countText.hidden || text === lastCount) return;
      lastCount = text;
      countText.textContent = text;
    },

    showCountdown(show) {
      countText.hidden = !show;
      if (!show) lastCount = '';
    },

    /**
     * Hand the whole phase or repeating square cycle to the compositor at once.
     *
     * `seekMs` is how far into the phase the session clock already is, so this
     * is equally the way a phase starts, the way a resumed session picks back
     * up, and the way a backgrounded one snaps to where it should be.
     *
     * `index` is the phase's place in the cycle, which the square guide needs
     * to know which side to travel.
     */
    setPhase(kind, durationMs, seekMs, paused, index = 0, resync = false) {
      if (phased && root.dataset.phase !== kind) root.dataset.phase = kind;

      // Scale is the part of this that bothers people, so reduced motion holds
      // the orb still and lets the breath read as light alone. With no scale to
      // carry it, that branch needs the glow's deeper fade to say as much.
      const reduced = document.documentElement.classList.contains('reduce-motion');
      // The engine still owns labels, cues and timing. Only rebuild the loop
      // for a seek, a ladder step or a change in motion preference.
      if (cycle && !resync && !paused && cycle.durationMs === durationMs && cycle.reduced === reduced) {
        return;
      }

      const next = [];
      const scale = reduced ? [REDUCED_SCALE, REDUCED_SCALE] : ORB;
      const fade = reduced ? FADE : ORB_FADE;
      // The square guide traces each edge linearly from corner to corner; match
      // that pace on the inner box and glow so expansion/contraction completes
      // right as the dot reaches the corner instead of stalling in the last second.
      const breathEase = square ? 'linear' : BREATH_EASE;
      const fullness = loopSquare ? SQUARE_FULLNESS : FULLNESS[kind] || FULLNESS.wait;
      const duration = loopSquare ? 4 * durationMs : durationMs;
      const seek = loopSquare ? index * durationMs + seekMs : seekMs;
      const iterations = loopSquare ? Infinity : 1;

      function breathe(node, sizes, opacities) {
        const [from, to] = fullness;
        if (from === to) {
          hold(next, node, { transform: `scale(${sizes[from]})`, opacity: opacities[from] });
        } else {
          play(next, node, breathFrames(fullness, sizes, opacities), duration, seek, breathEase, iterations);
        }
      }
      breathe(orb, scale, fade);
      if (!reduced) breathe(glow, GLOW, FADE);

      /* ------------------------------------------------------- arc / dot */

      if (square) {
        const path = loopSquare ? SQUARE_PATH : SIDES[index % 4];
        play(next, tracerPos, { transform: path }, duration, seek, 'linear', iterations);
      } else {
        play(next, arcRight, { transform: ARC_RIGHT, offset: ARC_OFFSETS }, durationMs, seekMs, 'linear');
        play(next, arcLeft, { transform: ARC_LEFT, offset: ARC_OFFSETS }, durationMs, seekMs, 'linear');
      }

      if (paused) {
        for (const anim of next) anim.pause();
      }

      // Cancel old animations only after their replacements are attached so
      // elements never briefly revert to their CSS rest state between phases.
      for (const anim of running) anim.cancel();
      running = next;
      cycle = loopSquare && !paused ? { durationMs, reduced } : null;
      // A resume seeks the guide via setPhase. Finish any interrupted pulse
      // without firing a fresh one or leaving the dot frozen mid-swell.
      if (resync && !paused) {
        for (const anim of pulses) {
          if (anim.playState === 'paused') anim.play();
        }
      }
    },

    /**
     * Mark a phase change on the square's dot: it swells and a ring bursts off
     * it. One-shot transform/opacity animations, so the compositor owns them
     * like everything else here. Does nothing without the square guide.
     */
    pulse() {
      if (!square) return;
      if (pulses.length) {
        for (const anim of pulses) {
          // play() rewinds a finished animation automatically. A late engine
          // event can leave the previous pulse partway through instead.
          if (anim.playState !== 'finished') anim.currentTime = 0;
          anim.play();
        }
        return;
      }
      pulses = [
        dot.animate(
          { transform: ['scale(1)', 'scale(1.8)', 'scale(1)'], offset: [0, 0.3, 1] },
          { duration: PULSE_MS, easing: 'ease-out' }
        ),
        halo.animate(
          { transform: ['scale(1)', 'scale(3.2)'], opacity: [0.9, 0] },
          { duration: PULSE_MS, easing: 'ease-out' }
        )
      ];
    },

    setPaused,

    destroy() {
      for (const anim of running) anim.cancel();
      for (const anim of pulses) anim.cancel();
      running = [];
      pulses = [];
      cycle = null;
    }
  };
}
