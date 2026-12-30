import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCROLL_DAMPING_CONFIG,
  commitDomScrollTop,
  computeAdaptiveStiffness,
  computeDesiredScrollTarget,
  createScrollControllerState,
  stepAutoScroll,
  stepVoiceScroll,
  syncVirtualScrollTop,
} from './scrollController';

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
});
