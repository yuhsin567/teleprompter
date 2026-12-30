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
 * `intraLineProgress` is reserved for Milestone 2 intra-line continuous interpolation.
 */
export interface ScrollTargetInput {
  elementTop: number;
  elementHeight: number;
  guideLinePx: number;
  lineHeightPx: number;
  scrollLeadLines: number;
  /** Reserved for M2: optional intra-line progress (0..1) */
  intraLineProgress?: number;
}

/**
 * Reserved for Milestone 2 monotonic anti-jitter guard.
 */
export interface MonotonicGuardOptions {
  enabled?: boolean;
  /** Small backward jitter (px) to suppress when monotonic guard is active */
  maxBackwardJitterPx?: number;
  /** Allow explicit backward movement (e.g. jumpToToken / confirmed rewind) */
  allowBackward?: boolean;
}

export interface ScrollControllerState {
  /** Floating-point scrollTop accumulator to avoid 120Hz sub-pixel truncation stalls */
  virtualScrollTop: number;
  /** Last DOM scrollTop written/observed by the controller */
  lastObservedDomScrollTop: number;
  /** Whether virtualScrollTop has been initialized from a live container */
  initialized: boolean;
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
  return {
    virtualScrollTop: Math.max(0, initialScrollTop),
    lastObservedDomScrollTop: Math.max(0, initialScrollTop),
    initialized: false,
  };
}

/**
 * Explicitly synchronize the floating-point accumulator with the real DOM scrollTop
 * (e.g. on manual wheel/touch scroll, jumpToToken, or reset).
 */
export function syncVirtualScrollTop(
  state: ScrollControllerState,
  domScrollTop: number
): void {
  const safe = Math.max(0, domScrollTop);
  state.virtualScrollTop = safe;
  state.lastObservedDomScrollTop = safe;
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
    state.initialized = true;
  }
}

/**
 * Compute desired scrollTop for a target word element relative to the reading guide line.
 */
export function computeDesiredScrollTarget(input: ScrollTargetInput): number {
  const leadPx = input.scrollLeadLines * input.lineHeightPx;
  const intraLineOffset =
    input.intraLineProgress !== undefined && input.intraLineProgress > 0
      ? clamp(input.intraLineProgress, 0, 1) * input.lineHeightPx
      : 0;
  return Math.max(
    0,
    input.elementTop - input.guideLinePx + input.elementHeight * 0.5 + leadPx + intraLineOffset
  );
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

  if (input.monotonicGuard?.enabled && !input.monotonicGuard.allowBackward) {
    const backwardDelta = state.virtualScrollTop - target;
    const maxJitter = input.monotonicGuard.maxBackwardJitterPx ?? 12;
    if (backwardDelta > 0 && backwardDelta <= maxJitter) {
      target = state.virtualScrollTop;
    }
  }

  const diff = target - state.virtualScrollTop;
  if (Math.abs(diff) <= deadbandPx) {
    state.lastObservedDomScrollTop = Math.max(0, input.actualScrollTop);
    return {
      nextScrollTop: state.virtualScrollTop,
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
