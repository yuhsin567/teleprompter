import { describe, expect, it } from 'vitest';
import {
  decodeTrackingStateCode,
  deriveTrackingState,
  encodeTrackingStateCode,
} from './trackingState';
import { FOLLOW_PRESETS } from './followPresets';

describe('trackingState 4-state derivation & compact wire codec', () => {
  const LINE_HEIGHT = 80;

  it('returns tracking during active aligned voice following', () => {
    expect(
      deriveTrackingState({
        mode: 'voice',
        isRunning: true,
        speechStatus: 'listening',
        silenceElapsedMs: 450,
        waitingAfterMs: FOLLOW_PRESETS.standard.waitingAfterMs,
        isNoiseGateSuppressed: false,
        scrollDiffPx: 32,
        lineHeightPx: LINE_HEIGHT,
      })
    ).toBe('tracking');
  });

  it('transitions to waiting when silence exceeds active preset waitingAfterMs', () => {
    // Standard preset: 2000ms threshold
    expect(
      deriveTrackingState({
        mode: 'voice',
        isRunning: true,
        speechStatus: 'listening',
        silenceElapsedMs: 1950,
        waitingAfterMs: FOLLOW_PRESETS.standard.waitingAfterMs,
      })
    ).toBe('tracking');

    expect(
      deriveTrackingState({
        mode: 'voice',
        isRunning: true,
        speechStatus: 'listening',
        silenceElapsedMs: 2000,
        waitingAfterMs: FOLLOW_PRESETS.standard.waitingAfterMs,
      })
    ).toBe('waiting');

    // Gentle (2800ms) stays tracking at 2200ms while responsive (1500ms) is already waiting at 1600ms
    expect(
      deriveTrackingState({
        mode: 'voice',
        isRunning: true,
        speechStatus: 'listening',
        silenceElapsedMs: 2200,
        waitingAfterMs: FOLLOW_PRESETS.gentle.waitingAfterMs,
      })
    ).toBe('tracking');

    expect(
      deriveTrackingState({
        mode: 'voice',
        isRunning: true,
        speechStatus: 'listening',
        silenceElapsedMs: 1600,
        waitingAfterMs: FOLLOW_PRESETS.responsive.waitingAfterMs,
      })
    ).toBe('waiting');
  });

  it('transitions to waiting when desktop micNoiseGate suppresses input or session is idle/paused/counting down', () => {
    expect(
      deriveTrackingState({
        mode: 'voice',
        isRunning: true,
        speechStatus: 'listening',
        silenceElapsedMs: 200,
        waitingAfterMs: 2000,
        isNoiseGateSuppressed: true,
      })
    ).toBe('waiting');

    expect(
      deriveTrackingState({
        mode: 'voice',
        isRunning: false,
        speechStatus: 'idle',
      })
    ).toBe('waiting');

    expect(
      deriveTrackingState({
        mode: 'voice',
        isRunning: true,
        speechStatus: 'listening',
        isCountingDown: true,
      })
    ).toBe('waiting');
  });

  it('returns catching when scroll lag exceeds 1.5 * lineHeightPx or jump catch-up is active', () => {
    // At exactly 1.5 lines (120px) -> still tracking; > 1.5 lines (121px) -> catching
    expect(
      deriveTrackingState({
        mode: 'voice',
        isRunning: true,
        speechStatus: 'listening',
        scrollDiffPx: 120,
        lineHeightPx: LINE_HEIGHT,
      })
    ).toBe('tracking');

    expect(
      deriveTrackingState({
        mode: 'voice',
        isRunning: true,
        speechStatus: 'listening',
        scrollDiffPx: 125,
        lineHeightPx: LINE_HEIGHT,
      })
    ).toBe('catching');

    expect(
      deriveTrackingState({
        mode: 'voice',
        isRunning: true,
        speechStatus: 'listening',
        scrollDiffPx: 10,
        lineHeightPx: LINE_HEIGHT,
        isJumpCatchingUp: true,
      })
    ).toBe('catching');
  });

  it('prioritizes reconnecting during ASR reconnect, error recovery, or watchdog triggers', () => {
    expect(
      deriveTrackingState({
        mode: 'voice',
        isRunning: true,
        speechStatus: 'reconnecting',
        scrollDiffPx: 300,
        lineHeightPx: LINE_HEIGHT,
      })
    ).toBe('reconnecting');

    expect(
      deriveTrackingState({
        mode: 'voice',
        isRunning: false,
        speechStatus: 'error',
      })
    ).toBe('reconnecting');

    expect(
      deriveTrackingState({
        mode: 'voice',
        isRunning: true,
        speechStatus: 'listening',
        isWatchdogTriggered: true,
      })
    ).toBe('reconnecting');
  });

  it('encodes and decodes compact wire codes cleanly', () => {
    for (const s of ['tracking', 'waiting', 'catching', 'reconnecting'] as const) {
      const code = encodeTrackingStateCode(s);
      expect(decodeTrackingStateCode(code)).toBe(s);
    }
    expect(decodeTrackingStateCode('t')).toBe('tracking');
    expect(decodeTrackingStateCode('w')).toBe('waiting');
    expect(decodeTrackingStateCode('c')).toBe('catching');
    expect(decodeTrackingStateCode('r')).toBe('reconnecting');
    expect(decodeTrackingStateCode(undefined)).toBeUndefined();
  });
});
