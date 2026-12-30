import {
  resolveInterpolatedLinePosition,
  type LineLayoutCache,
} from './lineLayoutCache';

export interface ScrollDampingConfig {
  /** Base exponential stiffness (1/s) for normal line transitions (95% settle <= 200ms at 15) */
  baseStiffness: number;
  /** Boosted stiffness (1/s) for large jumps > boostStartLines * lineHeightPx */
  boostStiffness: number;
  /** Distance multiple of lineHeightPx where adaptive stiffness boost begins */
  boostStartLines: number;
  /** Distance multiple of lineHeightPx where adaptive stiffness reaches boostStiffness */
  boostFullLines: number;
  /** Deadband in pixels below which damped scroll stops updating */
  deadbandPx: number;
}

export const DEFAULT_SCROLL_DAMPING_CONFIG: Readonly<ScrollDampingConfig> = Object.freeze({
  baseStiffness: 15,
  boostStiffness: 20,
  boostStartLines: 1.5,
  boostFullLines: 3.0,
  deadbandPx: 0.6,
});

/**
 * Target calculation input.
 * Supports intra-line continuous interpolation via `intraLineProgress` and optional `nextLineTop`.
 */
export interface ScrollTargetInput {
  elementTop: number;
  elementHeight: number;
  guideLinePx: number;
  lineHeightPx: number;
  scrollLeadLines: number;
  /** Optional intra-line progress in [0, 1] */
  intraLineProgress?: number;
  /** Optional next visual line top (px) for exact visual-line interpolation */
  nextLineTop?: number;
  /** Optional maximum scrollable height to clamp desired scroll within [0, maxScrollTop] */
  maxScrollTop?: number;
}

export interface CachedScrollTargetInput {
  cache: LineLayoutCache;
  cursor: number;
  guideLinePx: number;
  lineHeightPx: number;
  scrollLeadLines: number;
  maxScrollTop?: number;
}

/**
 * Monotonic anti-jitter guard options for normal forward voice following.
 */
export interface MonotonicGuardOptions {
  enabled?: boolean;
  /**
   * Maximum backward delta (px) to suppress when monotonic guard is active.
   * Defaults to `Infinity` (strictly monotonic forward) unless `allowBackward` is true.
   */
  maxBackwardJitterPx?: number;
  /** Allow explicit backward movement (e.g. jumpToToken / confirmed rewind / reset) */
  allowBackward?: boolean;
}

export interface ScrollControllerState {
  /** Floating-point scrollTop accumulator to avoid 120Hz sub-pixel truncation stalls */
  virtualScrollTop: number;
  /** Last DOM scrollTop written/observed by the controller */
  lastObservedDomScrollTop: number;
  /** Monotonic forward floor for desiredScroll during normal voice following */
  monotonicFloorScrollTop: number;
  /** Whether virtualScrollTop has been initialized from a live container */
  initialized: boolean;
}

/**
 * Guard state used by PrompterView to distinguish programmatic scrollTop writes
 * (rAF loop, jumpToToken, handleReset) from user-initiated scrollbar/wheel/touch scrolls.
 */
export interface ProgrammaticScrollGuardState {
  programmaticScrollTs: number;
  lastProgrammaticScrollTop: number;
  manualScrollPending: boolean;
  isTouchScrolling: boolean;
}

export function createProgrammaticScrollGuardState(
  initialScrollTop = 0
): ProgrammaticScrollGuardState {
  return {
    programmaticScrollTs: 0,
    lastProgrammaticScrollTop: Math.max(0, initialScrollTop),
    manualScrollPending: false,
    isTouchScrolling: false,
  };
}

/**
 * Synchronously record a programmatic scroll anchor (e.g. jumpToToken / handleReset)
 * and clear pending manual scroll flags so a 1-tick delayed async `scroll` event
 * cannot falsely trigger manual cursor re-anchoring 300ms later.
 */
export function markProgrammaticScroll(
  guard: ProgrammaticScrollGuardState,
  scrollTop: number,
  now: number
): void {
  guard.manualScrollPending = false;
  guard.isTouchScrolling = false;
  guard.lastProgrammaticScrollTop = Math.max(0, scrollTop);
  guard.programmaticScrollTs = now;
}

/**
 * Return true when a container `scroll` event matches a recent programmatic scroll write
 * and should be ignored rather than treated as external user scrolling.
 */
export function shouldIgnoreProgrammaticScrollEvent(
  guard: Readonly<ProgrammaticScrollGuardState>,
  currentScrollTop: number,
  now: number,
  windowMs = 80,
  tolerancePx = 2
): boolean {
  return (
    !guard.isTouchScrolling &&
    !guard.manualScrollPending &&
    now - guard.programmaticScrollTs < windowMs &&
    Math.abs(currentScrollTop - guard.lastProgrammaticScrollTop) <= tolerancePx
  );
}

export interface VoiceScrollStepInput {
  desiredScroll: number;
  actualScrollTop: number;
  maxScrollTop: number;
  dt: number;
  lineHeightPx: number;
  config?: Partial<ScrollDampingConfig>;
  /** Reserved for M2 monotonic anti-jitter guard */
  monotonicGuard?: MonotonicGuardOptions;
}

export interface VoiceScrollStepResult {
  nextScrollTop: number;
  /** Effective desiredScroll after clamping to [0, maxScrollTop] and monotonic guard */
  effectiveDesiredScroll: number;
  moved: boolean;
  settled: boolean;
  diff: number;
  stiffness: number;
  factor: number;
}

export interface AutoScrollStepInput {
  actualScrollTop: number;
  maxScrollTop: number;
  speedPxPerSec: number;
  dt: number;
}

export interface AutoScrollStepResult {
  nextScrollTop: number;
  moved: boolean;
  reachedEnd: boolean;
}

const EXTERNAL_SCROLL_SYNC_THRESHOLD_PX = 1.5;

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function createScrollControllerState(initialScrollTop = 0): ScrollControllerState {
  const safe = Math.max(0, initialScrollTop);
  return {
    virtualScrollTop: safe,
    lastObservedDomScrollTop: safe,
    monotonicFloorScrollTop: 0,
    initialized: false,
  };
}

/**
 * Reset or release the monotonic anti-jitter floor (e.g. on confirmed rewind,
 * jumpToToken, manual scroll, reset, remote jump, or script/layout changes).
 */
export function resetMonotonicFloor(
  state: ScrollControllerState,
  floorScrollTop = 0
): void {
  state.monotonicFloorScrollTop = Math.max(0, floorScrollTop);
}

/**
 * Explicitly synchronize the floating-point accumulator with the real DOM scrollTop
 * (e.g. on manual wheel/touch scroll, jumpToToken, or reset).
 * Also clears the monotonic floor so subsequent targets establish a fresh baseline.
 */
export function syncVirtualScrollTop(
  state: ScrollControllerState,
  domScrollTop: number
): void {
  const safe = Math.max(0, domScrollTop);
  state.virtualScrollTop = safe;
  state.lastObservedDomScrollTop = safe;
  state.monotonicFloorScrollTop = 0;
  state.initialized = true;
}

/**
 * Record the actual DOM scrollTop immediately after writing `container.scrollTop = nextScrollTop`.
 * Allows the controller to distinguish sub-pixel DOM rounding from external user scrolling.
 */
export function commitDomScrollTop(
  state: ScrollControllerState,
  domScrollTop: number
): void {
  state.lastObservedDomScrollTop = Math.max(0, domScrollTop);
  state.initialized = true;
}

function syncIfExternallyScrolled(
  state: ScrollControllerState,
  actualScrollTop: number
): void {
  const safeActual = Math.max(0, actualScrollTop);
  if (
    !state.initialized ||
    Math.abs(safeActual - state.lastObservedDomScrollTop) > EXTERNAL_SCROLL_SYNC_THRESHOLD_PX
  ) {
    state.virtualScrollTop = safeActual;
    state.lastObservedDomScrollTop = safeActual;
    state.monotonicFloorScrollTop = 0;
    state.initialized = true;
  }
}

/**
 * Compute desired scrollTop for a target word element relative to the reading guide line.
 */
export function computeDesiredScrollTarget(input: ScrollTargetInput): number {
  const leadPx = input.scrollLeadLines * input.lineHeightPx;
  const lineStepPx =
    input.nextLineTop !== undefined && input.nextLineTop > input.elementTop
      ? input.nextLineTop - input.elementTop
      : input.lineHeightPx;
  const intraLineOffset =
    input.intraLineProgress !== undefined && input.intraLineProgress > 0
      ? clamp(input.intraLineProgress, 0, 1) * lineStepPx
      : 0;
  const raw = Math.max(
    0,
    input.elementTop - input.guideLinePx + input.elementHeight * 0.5 + leadPx + intraLineOffset
  );
  if (input.maxScrollTop !== undefined) {
    return clamp(raw, 0, Math.max(0, input.maxScrollTop));
  }
  return raw;
}

/**
 * Compute continuous desired scrollTop directly from the cached visual line layout
 * using intra-line character/token progress interpolation (zero DOM layout reads).
 * Returns `null` if the cache is not yet populated.
 */
export function computeDesiredScrollFromCache(
  input: CachedScrollTargetInput
): number | null {
  const resolved = resolveInterpolatedLinePosition(input.cache, input.cursor);
  if (!resolved) return null;

  return computeDesiredScrollTarget({
    elementTop: resolved.line.top,
    nextLineTop: resolved.line.nextLineTop,
    elementHeight: resolved.line.height,
    guideLinePx: input.guideLinePx,
    lineHeightPx: input.lineHeightPx,
    scrollLeadLines: input.scrollLeadLines,
    intraLineProgress: resolved.progress,
    maxScrollTop: input.maxScrollTop,
  });
}

/**
 * Adaptive exponential damping stiffness:
 * - Uses `baseStiffness` (15) for normal single-line scrolling (95% settle <= 200ms).
 * - Smoothly ramps to `boostStiffness` (20) when remaining distance exceeds `1.5 * lineHeightPx`.
 */
export function computeAdaptiveStiffness(
  absDiff: number,
  lineHeightPx: number,
  config: Partial<ScrollDampingConfig> = {}
): number {
  const base = config.baseStiffness ?? DEFAULT_SCROLL_DAMPING_CONFIG.baseStiffness;
  const boost = config.boostStiffness ?? DEFAULT_SCROLL_DAMPING_CONFIG.boostStiffness;
  const startLines =
    config.boostStartLines ?? DEFAULT_SCROLL_DAMPING_CONFIG.boostStartLines;
  const fullLines =
    config.boostFullLines ?? DEFAULT_SCROLL_DAMPING_CONFIG.boostFullLines;

  if (lineHeightPx <= 0 || boost <= base) {
    return base;
  }

  const startPx = startLines * lineHeightPx;
  if (absDiff <= startPx) {
    return base;
  }

  const fullPx = Math.max(startPx + 1, fullLines * lineHeightPx);
  const t = clamp((absDiff - startPx) / (fullPx - startPx), 0, 1);
  const smooth = t * t * (3 - 2 * t);
  return base + (boost - base) * smooth;
}

/**
 * Advance damped voice-following scroll by one frame using floating-point accumulation.
 */
export function stepVoiceScroll(
  state: ScrollControllerState,
  input: VoiceScrollStepInput
): VoiceScrollStepResult {
  const maxScroll = Math.max(0, input.maxScrollTop);
  const deadbandPx =
    input.config?.deadbandPx ?? DEFAULT_SCROLL_DAMPING_CONFIG.deadbandPx;
  const baseStiffness =
    input.config?.baseStiffness ?? DEFAULT_SCROLL_DAMPING_CONFIG.baseStiffness;

  syncIfExternallyScrolled(state, input.actualScrollTop);

  let target = clamp(input.desiredScroll, 0, maxScroll);

  if (input.monotonicGuard?.enabled) {
    if (input.monotonicGuard.allowBackward) {
      // Explicit rewind / jump / reset: adopt the new target as the fresh floor
      state.monotonicFloorScrollTop = target;
    } else {
      const floor = Math.min(maxScroll, state.monotonicFloorScrollTop);
      const backwardDelta = floor - target;
      const maxJitter = input.monotonicGuard.maxBackwardJitterPx ?? Infinity;
      if (backwardDelta > 0 && backwardDelta <= maxJitter) {
        target = floor;
      } else {
        state.monotonicFloorScrollTop = target;
      }
    }
  } else {
    state.monotonicFloorScrollTop = target;
  }

  const diff = target - state.virtualScrollTop;
  if (Math.abs(diff) <= deadbandPx) {
    state.lastObservedDomScrollTop = Math.max(0, input.actualScrollTop);
    return {
      nextScrollTop: state.virtualScrollTop,
      effectiveDesiredScroll: target,
      moved: false,
      settled: true,
      diff,
      stiffness: baseStiffness,
      factor: 0,
    };
  }

  const stiffness = computeAdaptiveStiffness(
    Math.abs(diff),
    input.lineHeightPx,
    input.config
  );
  const safeDt = Math.max(0, input.dt);
  const factor = 1 - Math.exp(-stiffness * safeDt);
  const nextVirtual = clamp(state.virtualScrollTop + diff * factor, 0, maxScroll);

  state.virtualScrollTop = nextVirtual;

  return {
    nextScrollTop: nextVirtual,
    effectiveDesiredScroll: target,
    moved: true,
    settled: Math.abs(target - nextVirtual) <= deadbandPx,
    diff,
    stiffness,
    factor,
  };
}

/**
 * Advance constant-speed auto-scroll by one frame using floating-point accumulation,
 * preventing 120Hz sub-pixel truncation stalls on low scroll speeds.
 */
export function stepAutoScroll(
  state: ScrollControllerState,
  input: AutoScrollStepInput
): AutoScrollStepResult {
  const maxScroll = Math.max(0, input.maxScrollTop);
  syncIfExternallyScrolled(state, input.actualScrollTop);

  if (state.virtualScrollTop >= maxScroll) {
    return {
      nextScrollTop: maxScroll,
      moved: false,
      reachedEnd: true,
    };
  }

  const delta = Math.max(0, input.speedPxPerSec) * Math.max(0, input.dt);
  const nextVirtual = clamp(state.virtualScrollTop + delta, 0, maxScroll);
  const moved = nextVirtual !== state.virtualScrollTop;
  state.virtualScrollTop = nextVirtual;

  return {
    nextScrollTop: nextVirtual,
    moved,
    reachedEnd: nextVirtual >= maxScroll,
  };
}
