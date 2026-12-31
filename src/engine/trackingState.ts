import type {
  PrompterMode,
  SpeechStatus,
  TrackingState,
} from '../types/teleprompter';

export type TrackingStateNumericCode = 0 | 1 | 2 | 3;
export type TrackingStateCharCode = 't' | 'w' | 'c' | 'r';
export type TrackingStateWireCode = TrackingStateNumericCode | TrackingStateCharCode;

export const CATCHING_DISTANCE_LINES = 1.5;
export const DEFAULT_WAITING_AFTER_MS = 2000;

export interface TrackingStateInput {
  mode: PrompterMode;
  isRunning: boolean;
  speechStatus: SpeechStatus;
  /** True while 3-2-1 start countdown overlay is active */
  isCountingDown?: boolean;
  /** Milliseconds elapsed since last non-suppressed ASR result or tracking start */
  silenceElapsedMs?: number;
  /** Preset-configured silence threshold (ms) before transitioning to amber waiting */
  waitingAfterMs?: number;
  /** True when desktop micNoiseGate actively suppressed low-level ambient speech */
  isNoiseGateSuppressed?: boolean;
  /** Remaining distance (px) between desiredScroll and current scrollTop */
  scrollDiffPx?: number;
  /** Visual line height (px) for 1.5-line catch-up detection */
  lineHeightPx?: number;
  /** True during post-jump re-alignment catch-up window */
  isJumpCatchingUp?: boolean;
  /** True when ASR onstart watchdog / recovery is active */
  isWatchdogTriggered?: boolean;
}

/**
 * Pure 4-state minimal eye-line indicator derivation:
 * 1. `reconnecting`: ASR reconnecting, error recovery, or watchdog triggered in voice mode.
 * 2. `waiting`: Idle/paused/countdown, manual mode, desktop noise-gate suppression, or silence >= waitingAfterMs.
 * 3. `catching`: Large scroll catch-up (`|scrollDiffPx| > 1.5 * lineHeightPx`) or multi-token jump re-alignment.
 * 4. `tracking`: Steady active following.
 */
export function deriveTrackingState(input: TrackingStateInput): TrackingState {
  if (input.mode === 'voice') {
    if (
      input.speechStatus === 'reconnecting' ||
      input.speechStatus === 'error' ||
      input.isWatchdogTriggered
    ) {
      return 'reconnecting';
    }

    if (!input.isRunning || input.isCountingDown) {
      return 'waiting';
    }

    const linePx = input.lineHeightPx ?? 0;
    const absDiff = Math.abs(input.scrollDiffPx ?? 0);
    const isLargeScrollCatchUp =
      linePx > 0 && absDiff > CATCHING_DISTANCE_LINES * linePx;

    if (isLargeScrollCatchUp || input.isJumpCatchingUp) {
      return 'catching';
    }

    if (input.isNoiseGateSuppressed) {
      return 'waiting';
    }

    const waitingThreshold = input.waitingAfterMs ?? DEFAULT_WAITING_AFTER_MS;
    if (
      input.silenceElapsedMs !== undefined &&
      waitingThreshold > 0 &&
      input.silenceElapsedMs >= waitingThreshold
    ) {
      return 'waiting';
    }

    return 'tracking';
  }

  if (input.mode === 'auto') {
    if (!input.isRunning || input.isCountingDown) {
      return 'waiting';
    }
    return 'tracking';
  }

  return 'waiting';
}

/**
 * Encode `TrackingState` into a 1-byte numeric wire code (`0..3`) so `cursor-tick`
 * JSON stays strictly `< 120 bytes` even under worst-case numeric fields.
 */
export function encodeTrackingStateCode(state: TrackingState): TrackingStateNumericCode {
  switch (state) {
    case 'tracking':
      return 0;
    case 'waiting':
      return 1;
    case 'catching':
      return 2;
    case 'reconnecting':
      return 3;
  }
}

/**
 * Decode compact wire code (`0|1|2|3` or `'t'|'w'|'c'|'r'` or full state string)
 * back to `TrackingState`. Returns `undefined` for unrecognized/omitted values.
 */
export function decodeTrackingStateCode(code: unknown): TrackingState | undefined {
  switch (code) {
    case 0:
    case 't':
    case 'tracking':
      return 'tracking';
    case 1:
    case 'w':
    case 'waiting':
      return 'waiting';
    case 2:
    case 'c':
    case 'catching':
      return 'catching';
    case 3:
    case 'r':
    case 'reconnecting':
      return 'reconnecting';
    default:
      return undefined;
  }
}
