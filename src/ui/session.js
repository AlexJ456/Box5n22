import { el, icon, mmss, setText } from '../dom.js';
import { getExercise, ladderRungs, endKind, num } from '../exercises.js';
import { createRing } from './ring.js';
import * as audio from '../audio.js';
import * as voice from '../voice.js';
import * as haptics from '../haptics.js';
import * as wakelock from '../wakelock.js';
import { recordSession } from '../storage.js';
import { endTimeFor } from '../engine.js';

const SLEEP_DELAY = 20000;
/** Seconds of "get ready" before the first breath, when settings.leadIn is on. */
const LEAD_IN = 3;

export function session(app, props) {
  const { settings } = app;
  const exercise = getExercise(props.exerciseId);
  // One rung for an ordinary session; one per rise for a Box ladder. The
  // phase names never change between rungs, only the durations, so the first
  // rung is enough for anything that only needs the names.
  const rungs = ladderRungs(props.exerciseId, settings);
  const phases = rungs[0].phases;

  // One config, handed to both the HUD and the engine, so what the countdown
  // promises and what the session actually does cannot drift apart.
  const config = {
    rungs,
    mode: exercise.mode,
    limitSeconds: props.limitMinutes ? props.limitMinutes * 60 : 0,
    targetRounds: props.targetRounds || 0,
    endKind: endKind(props.exerciseId)
  };

  // What the HUD counts towards: the real end, not the limit. The session
  // always finishes the breath it is on, so these differ by up to a cycle.
  // Infinity for an open-ended session.
  const endsAt = endTimeFor(rungs, config);
  const targetRounds = config.targetRounds;
  const isRounds = exercise.mode === 'rounds';
  // A ladder changes the phase time mid-session, and the HUD says so; with
  // every phase of a Box cycle the same length, any phase's duration will do.
  const laddered = rungs.length > 1;

  /* ---------------------------------------------------------------- chrome */

  const hudTime = el('div', { class: 'hud__time' }, isRounds ? '' : '0:00');
  const endBtn = el(
    'button',
    { class: 'icon-btn', type: 'button', 'aria-label': 'End session', onclick: stop },
    [icon('close')]
  );
  const hud = el('div', { class: 'hud' }, [hudTime, endBtn]);

  // The square only makes sense with a side per phase.
  const ring = createRing({
    showCountdown: settings.countdown,
    square: settings.guide === 'square' && phases.length === 4,
    equalPhases: phases.every(phase => phase.duration === phases[0].duration),
    phased: settings.phaseColours,
    initialPhase: phases[0] ? phases[0].kind : null
  });

  const dots = phases.map((phase) =>
    el('div', { class: 'dot', 'data-kind': phase.kind }, [
      el('div', { class: 'dot__mark' }),
      el('div', { class: 'dot__label' }, phase.name)
    ])
  );
  const dotRow = el('div', { class: settings.phaseColours ? 'dots dots--phased' : 'dots' }, dots);

  const stage = el('div', { class: 'session__stage' }, [ring.el, dotRow]);

  const primaryBtn = el(
    'button',
    { class: 'btn btn--ghost', type: 'button', onclick: togglePause },
    [icon('pause'), el('span', {}, 'Pause')]
  );
  const foot = el('div', { class: 'session__foot' }, [primaryBtn]);

  const root = el('div', { class: 'screen session' }, [hud, stage, foot]);

  /* ------------------------------------------------------------ sleep mode */

  let sleepTimer = 0;
  let asleep = false;
  let lastHud = '';
  let pendingHud = '';
  let activeDot = -1;
  let pendingDot = -1;

  function syncDot(index) {
    if (index < 0 || index === activeDot) return;
    if (activeDot >= 0 && dots[activeDot]) dots[activeDot].classList.remove('is-active');
    if (dots[index]) dots[index].classList.add('is-active');
    activeDot = index;
  }

  function syncCoarse() {
    app.engine.setCoarse?.(!settings.countdown && (asleep || isRounds));
  }

  function wake() {
    if (asleep) {
      asleep = false;
      syncCoarse();
      if (pendingHud && pendingHud !== lastHud) {
        lastHud = pendingHud;
        setText(hudTime, pendingHud);
      }
      syncDot(pendingDot);
      root.classList.remove('is-dimmed');
      app.setBrightness(settings.brightness);
    }
    clearTimeout(sleepTimer);
    if (settings.sleepMode) sleepTimer = setTimeout(sleep, SLEEP_DELAY);
  }

  function sleep() {
    if (asleep || !settings.sleepMode) return;
    asleep = true;
    syncCoarse();
    root.classList.add('is-dimmed');
    app.setBrightness(Math.min(settings.brightness, settings.dimFloor));
  }

  root.addEventListener('pointerdown', wake, { passive: true });
  window.addEventListener('keydown', onKey);

  function onKey(event) {
    wake();
    // Before the first breath — the tap-to-begin screen or the lead-in — there
    // is nothing to pause. Space and Enter answer the tap screen; Esc leaves.
    if (!engine.active) {
      if (event.key === 'Escape') {
        stop();
      } else if (tapScreen && (event.key === 'Enter' || event.code === 'Space' || event.key === ' ')) {
        event.preventDefault();
        tapToBegin();
      }
      return;
    }
    if (event.code === 'Space' || event.key === ' ') {
      event.preventDefault();
      togglePause();
    } else if (event.key === 'Escape') {
      stop();
    }
  }

  /* --------------------------------------------------------------- engine  */

  const engine = app.engine;
  const off = [];

  off.push(engine.on('frame', onFrame));
  off.push(engine.on('phase', onPhase));
  off.push(engine.on('pause', frame => {
    onFrame(frame);
    updateGuide(frame);
  }));
  off.push(engine.on('end', onEnd));

  // The breath itself is not here: it is a set of compositor animations per
  // phase, handed to the ring at the boundary — scale, glow, arc and colour
  // alike — and the ambient pad is a set of curves on the audio clock, handed
  // over at the same moment. This runs on the engine's coarse tick and only
  // touches things that change at human speed.
  function onFrame(f) {
    if (settings.countdown) ring.setCountdown(num(f.countdown));

    const base = isRounds
      ? `Round ${Math.min(f.rounds + 1, targetRounds || f.rounds + 1)}${targetRounds ? ` of ${targetRounds}` : ''}`
      : Number.isFinite(endsAt)
        ? `${mmss(f.seconds)} / ${mmss(endsAt)}`
        : mmss(f.seconds);
    const label = laddered ? `${base} · ${num(f.phase.duration)}s` : base;
    pendingHud = label;
    if (!asleep && label !== lastHud) {
      lastHud = label;
      setText(hudTime, label);
    }
  }

  function updateGuide({ index, phase, phaseElapsed, ordinal, sampledAtMs, resynced, skipped }) {
    ring.setPhaseName(phase.name);
    ring.setPhase(phase.kind, phase.duration * 1000, phaseElapsed * 1000, engine.paused, index, {
      sampledAtMs,
      opening: ordinal === 0,
      resync: resynced || skipped > 0
    });
    pendingDot = index;
    if (!asleep) syncDot(index);
  }

  let completedNaturally = false;

  function onPhase(event) {
    const { phase, phaseElapsed, isFinal, initial, skipped, resynced } = event;
    if (isFinal) {
      // The session is over on this instant. `phase` is the one that just
      // completed; leaving the ring showing it is more honest than flashing up
      // the phase the session never breathes.
      completedNaturally = true;
      audio.completeCue();
      haptics.complete();
      return;
    }

    updateGuide(event);

    // `initial` opens the session, `resynced` is it coming back from a pause or
    // the background, and `skipped` counts boundaries that went by unseen while
    // it was away. None has earned a cue — otherwise a couple of minutes in
    // another app come back as a burst of chimes.
    const crossed = !initial && !resynced && skipped === 0;
    if (crossed) {
      audio.phaseCue(phase.kind);
      haptics.phase();
    }
    audio.scheduleCue(event.nextKind, event.boundaryMs);

    // The pad gets every phase event, cue or not: it has to be seeked exactly
    // like the ring. Only a crossed boundary earns the swell.
    audio.phase(phase.kind, phase.duration, phaseElapsed, crossed, event.sampledAtMs);

    // Voice speaks the first phase and the one you resume into as well — with
    // eyes closed, that is exactly when you want telling where you are — but
    // never the ones that went by unseen.
    if (settings.sound === 'voice' && skipped === 0 && !engine.paused) voice.say(phase.name);
  }

  function onEnd(summary) {
    recordSession({
      exercise: props.exerciseId,
      seconds: summary.seconds,
      rounds: summary.rounds,
      completed: summary.completed
    });
    app.go('complete', {
      ...summary,
      exerciseId: props.exerciseId,
      limitMinutes: props.limitMinutes || 0,
      targetRounds: props.targetRounds || 0
    });
  }

  function pauseSession() {
    engine.pause();
    audio.stop();
    voice.stop();
    primaryBtn.replaceChildren(icon('play'), el('span', {}, 'Resume'));
    wakelock.release();
  }

  function resumeSession() {
    if (settings.sound !== 'off') audio.unlock();
    engine.resume(); // re-seeks the ring itself, via a resynced phase event
    primaryBtn.replaceChildren(icon('pause'), el('span', {}, 'Pause'));
    wakelock.request(onWakeLockDenied);
  }

  function togglePause() {
    wake();
    if (engine.paused) resumeSession();
    else pauseSession();
  }

  /**
   * Leaving the app pauses the session. It used to keep running: switch to a
   * message, lock the phone, come back to find the breath had carried on
   * without you and the minutes recorded as if you had breathed them. Coming
   * back does not resume — that is one tap, and it should be yours.
   */
  let pausedAway = false;

  function onVisibility() {
    if (document.visibilityState === 'hidden') {
      // A lead-in or first-frame start left pending would start the session in
      // the background. Drop it, and start cleanly on the way back.
      if (leadTimer || startRaf) {
        clearTimeout(leadTimer);
        leadTimer = 0;
        if (startRaf) {
          cancelAnimationFrame(startRaf);
          startRaf = 0;
        }
        leadAway = true;
        return;
      }
      if (!engine.active || engine.paused) return;
      pauseSession();
      pausedAway = true;
    } else if (leadAway) {
      leadAway = false;
      audio.resume();
      begin();
    } else if (pausedAway) {
      pausedAway = false;
      wake();
      app.toast('Paused while you were away');
    }
  }

  document.addEventListener('visibilitychange', onVisibility);

  /**
   * User-initiated stop. The engine records it as an incomplete session — or,
   * before the first breath, there is nothing to record and it is just a way
   * back.
   */
  function stop() {
    if (engine.active) engine.end();
    else app.go('home');
  }

  /* ----------------------------------------------------------------- start */

  /**
   * iOS refuses the wake lock in Low Power Mode, which used to fail silently —
   * the screen would go dark mid-session with no explanation. Said once, not on
   * every re-request.
   */
  let warnedNoWakeLock = false;
  function onWakeLockDenied() {
    if (warnedNoWakeLock) return;
    warnedNoWakeLock = true;
    app.toast('Low Power Mode — your screen may sleep');
  }

  /**
   * A short count-in, so the first inhale is not the instant the button is
   * let go. Shown on the ring itself; nothing is recorded until it is over.
   */
  let leadTimer = 0;
  let startRaf = 0;
  let leadAway = false;

  function startSession() {
    syncCoarse();
    engine.start(config);
  }

  function begin() {
    if (!settings.leadIn) {
      if (typeof requestAnimationFrame === 'function') {
        // Start on the first rendered frame so mount layout/paint and async
        // AudioContext resume do not steal time from Phase 0.
        startRaf = requestAnimationFrame(() => {
          startRaf = 0;
          startSession();
        });
      } else {
        startSession();
      }
      return;
    }
    primaryBtn.disabled = true;
    ring.setPhaseName('Get ready');
    ring.showCountdown(true);
    const startedAt = performance.now();
    let n = LEAD_IN;
    const step = () => {
      if (n === 0) {
        leadTimer = 0;
        primaryBtn.disabled = false;
        ring.showCountdown(settings.countdown);
        startSession();
        return;
      }
      ring.setCountdown(String(n));
      const nextAt = startedAt + (LEAD_IN - n + 1) * 1000;
      n -= 1;
      leadTimer = setTimeout(step, Math.max(0, Math.ceil(nextAt - performance.now() - 1e-6)));
    };
    step();
  }

  /**
   * Opened from a shortcut link, nothing has been tapped yet, and neither the
   * AudioContext nor speech will start without a tap — Safari hands back a
   * context that never runs. So the link lands on one full-screen button.
   */
  let tapScreen = null;

  function unlockSound() {
    if (settings.sound !== 'off') audio.unlock();
    if (settings.sound === 'ambient') audio.warmAmbient();
    if (settings.sound === 'voice') voice.prime();
  }

  function tapToBegin() {
    if (!tapScreen) return;
    tapScreen.remove();
    tapScreen = null;
    unlockSound();
    begin();
  }

  audio.setMode(settings.sound);
  haptics.setEnabled(settings.haptics);

  if (props.tapToStart) {
    tapScreen = el('button', { class: 'tap-start', type: 'button', onclick: tapToBegin }, [
      el('div', {}, [exercise.name, el('span', {}, 'tap to begin')])
    ]);
    root.append(tapScreen);
  }

  return {
    el: root,
    mount() {
      wakelock.request(onWakeLockDenied);
      wake();
      if (!props.tapToStart) {
        // Already inside the Start tap from the home screen; run after mount so
        // animations never start on detached nodes when lead-in is off.
        unlockSound();
        begin();
      }
    },
    destroy() {
      off.forEach((fn) => fn());
      engine.dispose();
      ring.destroy();
      clearTimeout(sleepTimer);
      clearTimeout(leadTimer);
      if (startRaf) cancelAnimationFrame(startRaf);
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('visibilitychange', onVisibility);
      if (!completedNaturally) audio.stop();
      voice.stop();
      haptics.stop();
      wakelock.release();
      app.setBrightness(settings.brightness);
    }
  };
}
