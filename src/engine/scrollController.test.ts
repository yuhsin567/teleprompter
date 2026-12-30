import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCROLL_DAMPING_CONFIG,
  commitDomScrollTop,
  computeAdaptiveStiffness,
  computeDesiredScrollFromCache,
  computeDesiredScrollTarget,
  createProgrammaticScrollGuardState,
  createScrollControllerState,
  markProgrammaticScroll,
  resetMonotonicFloor,
  shouldIgnoreProgrammaticScrollEvent,
  stepAutoScroll,
  stepVoiceScroll,
  syncVirtualScrollTop,
} from './scrollController';
import { buildLineLayoutCacheFromMeasurements } from './lineLayoutCache';
import {
  clearTelemetry,
  createScrollTelemetryTracker,
  getTelemetryEvents,
} from '../utils/telemetry';

describe('scrollController', () => {
  const LINE_HEIGHT = 80; // e.g. 50px font * 1.6 lineHeight

  it('converges 95% within <= 200ms for normal single-line scrolling at 60fps and 120fps', () => {
    for (const fps of [60, 120]) {
      const dt = 1 / fps;
      const state = createScrollControllerState(0);
      syncVirtualScrollTop(state, 0);

      let domScrollTop = 0;
      const target = LINE_HEIGHT; // 1 line jump
      let elapsedMs = 0;
      let settledAtMs: number | null = null;

      for (let i = 0; i < fps; i++) {
        elapsedMs += dt * 1000;
        const step = stepVoiceScroll(state, {
          desiredScroll: target,
          actualScrollTop: domScrollTop,
          maxScrollTop: 2000,
          dt,
          lineHeightPx: LINE_HEIGHT,
        });
        if (step.moved) {
          domScrollTop = step.nextScrollTop;
          commitDomScrollTop(state, domScrollTop);
        }
        if (Math.abs(target - domScrollTop) / target < 0.05) {
          settledAtMs = elapsedMs;
          break;
        }
      }

      expect(settledAtMs).not.toBeNull();
      expect(settledAtMs!).toBeLessThanOrEqual(200.5);
    }
  });

  it('boosts stiffness smoothly above 1.5 * lineHeightPx and catches up faster on large jumps', () => {
    const base = computeAdaptiveStiffness(LINE_HEIGHT, LINE_HEIGHT);
    const threshold = computeAdaptiveStiffness(1.5 * LINE_HEIGHT, LINE_HEIGHT);
    const midBoost = computeAdaptiveStiffness(2.25 * LINE_HEIGHT, LINE_HEIGHT);
    const fullBoost = computeAdaptiveStiffness(3.5 * LINE_HEIGHT, LINE_HEIGHT);

    expect(base).toBe(DEFAULT_SCROLL_DAMPING_CONFIG.baseStiffness);
    expect(threshold).toBe(base);
    expect(midBoost).toBeGreaterThan(base);
    expect(midBoost).toBeLessThan(DEFAULT_SCROLL_DAMPING_CONFIG.boostStiffness);
    expect(fullBoost).toBe(DEFAULT_SCROLL_DAMPING_CONFIG.boostStiffness);
    expect(fullBoost).toBeGreaterThanOrEqual(18);
    expect(fullBoost).toBeLessThanOrEqual(20);

    // Verify large 4-line jump converges faster than base-only stiffness
    const dt = 1 / 60;
    const adaptiveState = createScrollControllerState(0);
    const fixedState = createScrollControllerState(0);
    syncVirtualScrollTop(adaptiveState, 0);
    syncVirtualScrollTop(fixedState, 0);

    let domAdaptive = 0;
    let domFixed = 0;
    const bigTarget = 4 * LINE_HEIGHT;

    for (let i = 0; i < 6; i++) {
      const a = stepVoiceScroll(adaptiveState, {
        desiredScroll: bigTarget,
        actualScrollTop: domAdaptive,
        maxScrollTop: 2000,
        dt,
        lineHeightPx: LINE_HEIGHT,
      });
      domAdaptive = a.nextScrollTop;
      commitDomScrollTop(adaptiveState, domAdaptive);

      const f = stepVoiceScroll(fixedState, {
        desiredScroll: bigTarget,
        actualScrollTop: domFixed,
        maxScrollTop: 2000,
        dt,
        lineHeightPx: LINE_HEIGHT,
        config: { boostStiffness: DEFAULT_SCROLL_DAMPING_CONFIG.baseStiffness },
      });
      domFixed = f.nextScrollTop;
      commitDomScrollTop(fixedState, domFixed);
    }

    expect(domAdaptive).toBeGreaterThan(domFixed);
  });

  it('prevents 120Hz sub-pixel truncation stalls in both auto and voice modes', () => {
    const dt120 = 1 / 120;

    // Auto-scroll at 30 px/s -> 0.25 px/frame (< 1px per frame)
    const autoState = createScrollControllerState(0);
    syncVirtualScrollTop(autoState, 0);
    let integerDomScroll = 0;

    for (let i = 0; i < 120; i++) {
      const step = stepAutoScroll(autoState, {
        actualScrollTop: integerDomScroll,
        maxScrollTop: 2000,
        speedPxPerSec: 30,
        dt: dt120,
      });
      // Simulate integer-truncating browser scrollTop (like iPad Pro 120Hz rounding)
      integerDomScroll = Math.floor(step.nextScrollTop);
      commitDomScrollTop(autoState, integerDomScroll);
    }
    expect(integerDomScroll).toBe(30);

    // Voice tail convergence where each 120Hz step is < 0.5px
    const voiceState = createScrollControllerState(0);
    syncVirtualScrollTop(voiceState, 0);
    let domTail = 0;
    const target = 4; // small 4px shift -> initial 120Hz step is ~0.47px (< 1px)

    for (let i = 0; i < 60; i++) {
      const step = stepVoiceScroll(voiceState, {
        desiredScroll: target,
        actualScrollTop: domTail,
        maxScrollTop: 2000,
        dt: dt120,
        lineHeightPx: LINE_HEIGHT,
      });
      if (step.moved) {
        domTail = Math.floor(step.nextScrollTop);
        commitDomScrollTop(voiceState, domTail);
      }
    }
    expect(domTail).toBeGreaterThanOrEqual(3);
  });

  it('resyncs virtualScrollTop cleanly after manual user scrolling without snapping back', () => {
    const state = createScrollControllerState(0);
    syncVirtualScrollTop(state, 0);

    // Advance programmatically to ~50px
    const s1 = stepVoiceScroll(state, {
      desiredScroll: 200,
      actualScrollTop: 0,
      maxScrollTop: 2000,
      dt: 1 / 60,
      lineHeightPx: LINE_HEIGHT,
    });
    commitDomScrollTop(state, s1.nextScrollTop);
    expect(state.virtualScrollTop).toBeGreaterThan(20);

    // User manually scrolls to 600px (external DOM scroll)
    const manualDomTop = 600;
    const s2 = stepVoiceScroll(state, {
      desiredScroll: 640,
      actualScrollTop: manualDomTop,
      maxScrollTop: 2000,
      dt: 1 / 60,
      lineHeightPx: LINE_HEIGHT,
    });
    // Must step forward from 600, NOT jump back to ~50
    expect(s2.nextScrollTop).toBeGreaterThan(600);
    expect(s2.nextScrollTop).toBeLessThanOrEqual(640);

    // Explicit sync also works immediately
    syncVirtualScrollTop(state, 120);
    expect(state.virtualScrollTop).toBe(120);
    expect(state.lastObservedDomScrollTop).toBe(120);
  });

  it('computes desired scroll target with lead lines and supports reserved M2 intra-line progress', () => {
    const baseTarget = computeDesiredScrollTarget({
      elementTop: 500,
      elementHeight: 60,
      guideLinePx: 200,
      lineHeightPx: 80,
      scrollLeadLines: 1.0,
    });
    expect(baseTarget).toBe(410); // 500 - 200 + 30 + 80

    const interpolated = computeDesiredScrollTarget({
      elementTop: 500,
      elementHeight: 60,
      guideLinePx: 200,
      lineHeightPx: 80,
      scrollLeadLines: 1.0,
      intraLineProgress: 0.5,
    });
    expect(interpolated).toBe(450); // + 0.5 * 80
  });

  it('enforces monotonic anti-jitter guard during forward voice reading and releases on rewind/jump/manual/reset', () => {
    const state = createScrollControllerState(0);
    syncVirtualScrollTop(state, 0);
    let domTop = 0;

    // Advance forward to desiredScroll = 240
    for (let i = 0; i < 20; i++) {
      const step = stepVoiceScroll(state, {
        desiredScroll: 240,
        actualScrollTop: domTop,
        maxScrollTop: 2000,
        dt: 1 / 60,
        lineHeightPx: LINE_HEIGHT,
        monotonicGuard: { enabled: true },
      });
      if (step.moved) {
        domTop = step.nextScrollTop;
        commitDomScrollTop(state, domTop);
      }
    }
    const peakTop = domTop;
    expect(peakTop).toBeGreaterThan(235);

    // Minor/moderate backward jitter while reading forward must NOT pull viewport backward
    const jitter1 = stepVoiceScroll(state, {
      desiredScroll: 230,
      actualScrollTop: domTop,
      maxScrollTop: 2000,
      dt: 1 / 60,
      lineHeightPx: LINE_HEIGHT,
      monotonicGuard: { enabled: true },
    });
    expect(jitter1.effectiveDesiredScroll).toBe(240);
    expect(jitter1.nextScrollTop).toBeGreaterThanOrEqual(peakTop);

    const jitter2 = stepVoiceScroll(state, {
      desiredScroll: 205,
      actualScrollTop: domTop,
      maxScrollTop: 2000,
      dt: 1 / 60,
      lineHeightPx: LINE_HEIGHT,
      monotonicGuard: { enabled: true },
    });
    expect(jitter2.effectiveDesiredScroll).toBe(240);
    expect(jitter2.nextScrollTop).toBeGreaterThanOrEqual(peakTop);

    // Explicit confirmed rewind (allowBackward: true) releases floor and smoothly moves back
    const rewindStep1 = stepVoiceScroll(state, {
      desiredScroll: 120,
      actualScrollTop: domTop,
      maxScrollTop: 2000,
      dt: 1 / 60,
      lineHeightPx: LINE_HEIGHT,
      monotonicGuard: { enabled: true, allowBackward: true },
    });
    expect(rewindStep1.effectiveDesiredScroll).toBe(120);
    expect(rewindStep1.nextScrollTop).toBeLessThan(peakTop);
    domTop = rewindStep1.nextScrollTop;
    commitDomScrollTop(state, domTop);

    // Subsequent frames with allowBackward: false keep converging smoothly to 120 without snapping back to 240
    for (let i = 0; i < 20; i++) {
      const s = stepVoiceScroll(state, {
        desiredScroll: 120,
        actualScrollTop: domTop,
        maxScrollTop: 2000,
        dt: 1 / 60,
        lineHeightPx: LINE_HEIGHT,
        monotonicGuard: { enabled: true, allowBackward: false },
      });
      if (s.moved) {
        domTop = s.nextScrollTop;
        commitDomScrollTop(state, domTop);
      }
    }
    expect(Math.abs(domTop - 120)).toBeLessThan(2);

    // Explicit reset / jumpToToken clears floor cleanly
    resetMonotonicFloor(state, 0);
    syncVirtualScrollTop(state, 0);
    expect(state.virtualScrollTop).toBe(0);
    expect(state.monotonicFloorScrollTop).toBe(0);
  });

  it('emits M0 scroll_start and scroll_settled telemetry cleanly during intra-line cached scrolling', () => {
    clearTelemetry();
    const cache = buildLineLayoutCacheFromMeasurements(
      Array.from({ length: 20 }, (_, i) => ({
        tokenIndex: i,
        top: 200 + Math.floor(i / 10) * LINE_HEIGHT,
        height: 60,
      })),
      20,
      LINE_HEIGHT
    );

    const state = createScrollControllerState(0);
    syncVirtualScrollTop(state, 0);
    const tracker = createScrollTelemetryTracker('host');
    let domTop = 0;
    let now = 1000;

    // Move within line 0 from cursor 0 -> cursor 4 (intra-line step of 32px)
    const desired = computeDesiredScrollFromCache({
      cache,
      cursor: 4,
      guideLinePx: 150,
      lineHeightPx: LINE_HEIGHT,
      scrollLeadLines: 0,
      maxScrollTop: 1000,
    })!;

    for (let frame = 0; frame < 30; frame++) {
      now += 16.67;
      const prev = domTop;
      const step = stepVoiceScroll(state, {
        desiredScroll: desired,
        actualScrollTop: prev,
        maxScrollTop: 1000,
        dt: 1 / 60,
        lineHeightPx: LINE_HEIGHT,
        monotonicGuard: { enabled: true },
      });
      if (step.moved) {
        domTop = step.nextScrollTop;
        commitDomScrollTop(state, domTop);
      }
      tracker.observe({
        desiredScroll: step.effectiveDesiredScroll,
        prevScrollTop: prev,
        afterScrollTop: domTop,
        maxScroll: 1000,
        cursor: 4,
        missStreak: 0,
        mode: 'voice',
        cycleId: 1,
        t_result: 990,
        t_cursor: 992,
        now,
      });
    }

    const events = getTelemetryEvents();
    expect(events.map((e) => e.type)).toEqual(['scroll_start', 'scroll_settled']);
    expect(events[1].t_scroll_settled! - events[0].t_scroll_start!).toBeLessThanOrEqual(220);
  });

  it('prevents jumpToToken async scroll race by marking programmatic scroll anchor & clearing manual pending state', () => {
    const guard = createProgrammaticScrollGuardState(120);
    // Simulate prior wheel/touch scroll leaving manualScrollPending true at scrollTop 420
    guard.manualScrollPending = true;
    guard.isTouchScrolling = false;
    guard.lastProgrammaticScrollTop = 120;
    guard.programmaticScrollTs = 1000;

    // User clicks jumpToToken at t = 1500 while container.scrollTop is 420
    markProgrammaticScroll(guard, 420, 1500);
    expect(guard.manualScrollPending).toBe(false);
    expect(guard.lastProgrammaticScrollTop).toBe(420);
    expect(guard.programmaticScrollTs).toBe(1500);

    // 1-tick delayed async browser scroll event arrives at t = 1516 with scrollTop = 421 -> MUST be ignored
    expect(shouldIgnoreProgrammaticScrollEvent(guard, 421, 1516)).toBe(true);

    // Genuine external scrollbar drag far away (> 2px) or outside 80ms window is NOT ignored
    expect(shouldIgnoreProgrammaticScrollEvent(guard, 460, 1516)).toBe(false);
    expect(shouldIgnoreProgrammaticScrollEvent(guard, 420, 1600)).toBe(false);
  });

  it('aligns running handleReset directly to desiredScroll(0) in one step with zero transition jump', () => {
    const cache = buildLineLayoutCacheFromMeasurements(
      Array.from({ length: 12 }, (_, i) => ({
        tokenIndex: i,
        top: 260 + Math.floor(i / 6) * LINE_HEIGHT,
        height: 60,
      })),
      12,
      LINE_HEIGHT
    );

    const desiredZero = computeDesiredScrollFromCache({
      cache,
      cursor: 0,
      guideLinePx: 200,
      lineHeightPx: LINE_HEIGHT,
      scrollLeadLines: 0.5,
      maxScrollTop: 1000,
    })!;
    expect(desiredZero).toBeGreaterThan(0);

    const state = createScrollControllerState(500);
    resetMonotonicFloor(state, desiredZero);
    syncVirtualScrollTop(state, desiredZero);
    commitDomScrollTop(state, desiredZero);

    // Very next rAF frame at cursor 0 must already be settled (no 1-frame jump from 0 -> desiredZero)
    const nextFrame = stepVoiceScroll(state, {
      desiredScroll: desiredZero,
      actualScrollTop: desiredZero,
      maxScrollTop: 1000,
      dt: 1 / 60,
      lineHeightPx: LINE_HEIGHT,
      monotonicGuard: { enabled: true },
    });
    expect(nextFrame.moved).toBe(false);
    expect(nextFrame.settled).toBe(true);
    expect(nextFrame.nextScrollTop).toBe(desiredZero);
  });
});
