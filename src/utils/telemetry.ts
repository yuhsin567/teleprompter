export type TelemetryRole = 'host' | 'mirror';

export type TelemetryEventType =
  | 'speech_result'
  | 'cursor_update'
  | 'scroll_start'
  | 'scroll_settled'
  | 'peer_broadcast';

export interface TelemetryEvent {
  /** Monotonic event sequence number */
  readonly seq: number;
  /** Event category */
  readonly type: TelemetryEventType;
  /** Emitter role (primary prompter host vs synchronized mirror display) */
  readonly role: TelemetryRole;
  /** performance.now() timestamp when this event was recorded */
  readonly ts: number;
  /** performance.now() when processSpokenText / onResult received speech input */
  readonly t_result?: number;
  /** performance.now() when alignment completed and cursor updated */
  readonly t_cursor?: number;
  /** performance.now() when rAF scroll loop started moving scrollTop for a new target */
  readonly t_scroll_start?: number;
  /** performance.now() when rAF scroll loop converged (<5% error or <=0.6px) */
  readonly t_scroll_settled?: number;
  /** Current speakable token cursor index */
  readonly cursor?: number;
  /** Target scrollTop computed by the scroll engine */
  readonly desiredScroll?: number;
  /** Actual DOM container scrollTop */
  readonly scrollTop?: number;
  /** Current consecutive alignment miss streak (consecutiveMissesRef.current) */
  readonly missStreak?: number;
  /** Serialized UTF-8 byte length of WebRTC broadcastState payload */
  readonly peerPayloadBytes?: number;
  /** Whether alignment matched (present on cursor_update from speech alignment) */
  readonly matched?: boolean;
  /** Trigger source for speech/cursor events */
  readonly source?: 'asr' | 'simulator' | 'remote';
  /** Active prompter mode */
  readonly mode?: 'voice' | 'auto' | 'manual';
  /** Number of connected peers at broadcast time */
  readonly peerCount?: number;
}

export type TelemetryEventInput = Omit<TelemetryEvent, 'seq' | 'ts'> & {
  ts?: number;
};

export type TelemetrySubscriber = (event: Readonly<TelemetryEvent>) => void;

export interface FlowPromptTelemetryAPI {
  readonly getEvents: () => ReadonlyArray<Readonly<TelemetryEvent>>;
  readonly getLatest: () => Readonly<TelemetryEvent> | null;
  readonly clear: () => void;
  readonly subscribe: (cb: TelemetrySubscriber) => () => void;
  readonly isEnabled: () => boolean;
}

declare global {
  interface Window {
    __FLOWPROMPT_TELEMETRY_ENABLED__?: boolean;
    __FLOWPROMPT_TELEMETRY__?: FlowPromptTelemetryAPI;
  }
}

export const TELEMETRY_EVENT_NAME = 'flowprompt:telemetry';
export const TELEMETRY_BUFFER_LIMIT = 2000;

const ENV_TELEMETRY_DEFAULT = Boolean(
  import.meta.env?.DEV || import.meta.env?.MODE === 'test'
);

const ringBuffer: Array<Readonly<TelemetryEvent> | undefined> = new Array(
  TELEMETRY_BUFFER_LIMIT
);
let ringHead = 0;
let ringSize = 0;
let eventSeq = 0;
const subscribers = new Set<TelemetrySubscriber>();

let cachedSearch: string | null = null;
let cachedUrlEnabled = false;
let sharedTextEncoder: TextEncoder | null = null;

function isUrlTelemetryEnabled(): boolean {
  if (typeof window === 'undefined' || !window.location) return false;
  const search = window.location.search ?? '';
  if (search !== cachedSearch) {
    cachedSearch = search;
    try {
      cachedUrlEnabled = new URLSearchParams(search).get('telemetry') === '1';
    } catch {
      cachedUrlEnabled = false;
    }
  }
  return cachedUrlEnabled;
}

/**
 * Pure resolver for telemetry enablement given an environment default flag.
 * Exported primarily so tests can verify production (`envDefault = false`) behavior.
 */
export function resolveTelemetryEnabled(
  envDefault: boolean = ENV_TELEMETRY_DEFAULT
): boolean {
  if (typeof window !== 'undefined') {
    const override = window.__FLOWPROMPT_TELEMETRY_ENABLED__;
    if (override === true) return true;
    if (override === false) return false;
  }
  if (envDefault) return true;
  return isUrlTelemetryEnabled();
}

/**
 * Determine whether read-only telemetry is enabled.
 * Enabled by default in DEV/test builds, via `?telemetry=1`, or via
 * `window.__FLOWPROMPT_TELEMETRY_ENABLED__ = true`.
 * Setting `window.__FLOWPROMPT_TELEMETRY_ENABLED__ = false` explicitly disables it.
 */
export function isTelemetryEnabled(): boolean {
  return resolveTelemetryEnabled(ENV_TELEMETRY_DEFAULT);
}

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export function getTelemetryEvents(): ReadonlyArray<Readonly<TelemetryEvent>> {
  if (ringSize === 0) return [];
  const out = new Array<Readonly<TelemetryEvent>>(ringSize);
  for (let i = 0; i < ringSize; i++) {
    out[i] = ringBuffer[(ringHead + i) % TELEMETRY_BUFFER_LIMIT]!;
  }
  return out;
}

export function getLatestTelemetryEvent(): Readonly<TelemetryEvent> | null {
  if (ringSize === 0) return null;
  const idx = (ringHead + ringSize - 1) % TELEMETRY_BUFFER_LIMIT;
  return ringBuffer[idx] ?? null;
}

export function clearTelemetry(): void {
  ringBuffer.fill(undefined);
  ringHead = 0;
  ringSize = 0;
}

export function subscribeTelemetry(cb: TelemetrySubscriber): () => void {
  subscribers.add(cb);
  return () => {
    subscribers.delete(cb);
  };
}

const telemetryApi: FlowPromptTelemetryAPI = Object.freeze({
  getEvents: getTelemetryEvents,
  getLatest: getLatestTelemetryEvent,
  clear: clearTelemetry,
  subscribe: subscribeTelemetry,
  isEnabled: isTelemetryEnabled,
});

export function installTelemetryGlobal(): void {
  if (typeof window !== 'undefined') {
    window.__FLOWPROMPT_TELEMETRY__ = telemetryApi;
  }
}

installTelemetryGlobal();

/**
 * Measure UTF-8 serialized byte size of a JSON payload.
 * Call only when `isTelemetryEnabled()` is true to avoid overhead in production.
 */
export function measurePayloadBytes(payload: unknown): number {
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
  if (typeof TextEncoder !== 'undefined') {
    if (!sharedTextEncoder) {
      sharedTextEncoder = new TextEncoder();
    }
    return sharedTextEncoder.encode(json).byteLength;
  }
  if (typeof Blob !== 'undefined') {
    return new Blob([json]).size;
  }
  return json.length;
}

/**
 * Record a read-only telemetry event into the fixed-size ring buffer,
 * notify subscribers, and dispatch `flowprompt:telemetry` CustomEvent.
 * No-ops immediately when telemetry is disabled.
 */
export function recordTelemetry(
  input: TelemetryEventInput
): Readonly<TelemetryEvent> | null {
  if (!isTelemetryEnabled()) return null;

  if (typeof window !== 'undefined' && !window.__FLOWPROMPT_TELEMETRY__) {
    window.__FLOWPROMPT_TELEMETRY__ = telemetryApi;
  }

  const event: Readonly<TelemetryEvent> = Object.freeze({
    ...input,
    seq: ++eventSeq,
    ts: input.ts ?? nowMs(),
  });

  if (ringSize < TELEMETRY_BUFFER_LIMIT) {
    ringBuffer[(ringHead + ringSize) % TELEMETRY_BUFFER_LIMIT] = event;
    ringSize += 1;
  } else {
    ringBuffer[ringHead] = event;
    ringHead = (ringHead + 1) % TELEMETRY_BUFFER_LIMIT;
  }

  for (const cb of subscribers) {
    try {
      cb(event);
    } catch {
      // Read-only telemetry subscribers must never interfere with app execution
    }
  }

  if (
    typeof window !== 'undefined' &&
    typeof window.dispatchEvent === 'function' &&
    typeof CustomEvent === 'function'
  ) {
    try {
      window.dispatchEvent(
        new CustomEvent(TELEMETRY_EVENT_NAME, { detail: event })
      );
    } catch {
      // Ignore dispatch errors in restricted environments
    }
  }

  return event;
}

export interface ScrollTelemetrySample {
  desiredScroll: number;
  prevScrollTop: number;
  afterScrollTop: number;
  maxScroll: number;
  cursor: number;
  missStreak?: number;
  mode: 'voice' | 'auto' | 'manual';
  cycleId?: number;
  t_result?: number;
  t_cursor?: number;
  now?: number;
}

export interface ScrollTelemetryTracker {
  observe: (sample: ScrollTelemetrySample) => void;
  reset: () => void;
}

/**
 * Read-only observer for 60fps scroll rAF loops.
 * Emits `scroll_start` when scrollTop begins moving toward a new target
 * (>= 1px total movement or non-zero pursuit step) and `scroll_settled`
 * when error converges within < 5% of initial delta or <= 0.6px (or scroll boundary clamp).
 */
export function createScrollTelemetryTracker(
  role: TelemetryRole
): ScrollTelemetryTracker {
  let active = false;
  let started = false;
  let targetDesiredScroll = 0;
  let lastDesiredScroll: number | null = null;
  let lastObservedScrollTop: number | null = null;
  let startScrollTop = 0;
  let initialAbsDiff = 0;
  let tScrollStart: number | undefined;
  let tResult: number | undefined;
  let tCursor: number | undefined;
  let consumedCycleId = 0;

  const reset = () => {
    active = false;
    started = false;
    targetDesiredScroll = 0;
    lastDesiredScroll = null;
    lastObservedScrollTop = null;
    startScrollTop = 0;
    initialAbsDiff = 0;
    tScrollStart = undefined;
    tResult = undefined;
    tCursor = undefined;
  };

  const observe = (sample: ScrollTelemetrySample) => {
    if (!isTelemetryEnabled()) return;

    const ts = sample.now ?? nowMs();
    const {
      desiredScroll,
      prevScrollTop,
      afterScrollTop,
      maxScroll,
      cursor,
      missStreak,
      mode,
    } = sample;

    // Detect external scroll jumps (e.g. manual wheel scroll or reset) so subsequent recentering is tracked cleanly
    if (
      !active &&
      lastObservedScrollTop !== null &&
      Math.abs(prevScrollTop - lastObservedScrollTop) >= 5
    ) {
      lastDesiredScroll = null;
    }

    const diffBefore = Math.abs(desiredScroll - prevScrollTop);
    const remainingDiff = Math.abs(desiredScroll - afterScrollTop);
    const movedThisFrame = Math.abs(afterScrollTop - prevScrollTop);

    const isNewTarget =
      diffBefore > 0.6 &&
      (lastDesiredScroll === null || Math.abs(desiredScroll - lastDesiredScroll) >= 1);

    if (isNewTarget) {
      active = true;
      started = false;
      targetDesiredScroll = desiredScroll;
      lastDesiredScroll = desiredScroll;
      startScrollTop = prevScrollTop;
      initialAbsDiff = diffBefore;
      tScrollStart = undefined;

      if (sample.cycleId !== undefined && sample.cycleId !== consumedCycleId) {
        consumedCycleId = sample.cycleId;
        tResult = sample.t_result;
        tCursor = sample.t_cursor;
      } else {
        tResult = undefined;
        tCursor = undefined;
      }
    }

    if (active) {
      const totalMoved = Math.abs(afterScrollTop - startScrollTop);

      if (!started && (totalMoved >= 1 || movedThisFrame > 0)) {
        started = true;
        tScrollStart = ts;
        recordTelemetry({
          type: 'scroll_start',
          role,
          ts,
          t_result: tResult,
          t_cursor: tCursor,
          t_scroll_start: ts,
          cursor,
          desiredScroll: targetDesiredScroll,
          scrollTop: afterScrollTop,
          missStreak,
          mode,
        });
      }

      if (started) {
        const hitLowerClamp = afterScrollTop <= 0.5 && targetDesiredScroll <= 0.5;
        const hitUpperClamp =
          afterScrollTop >= maxScroll - 0.5 &&
          targetDesiredScroll >= maxScroll - 0.5 &&
          movedThisFrame === 0;
        const withinRatioThreshold =
          initialAbsDiff > 0 && remainingDiff / initialAbsDiff < 0.05;
        const withinPixelThreshold = remainingDiff <= 0.6;

        if (
          withinPixelThreshold ||
          withinRatioThreshold ||
          hitLowerClamp ||
          hitUpperClamp
        ) {
          active = false;
          recordTelemetry({
            type: 'scroll_settled',
            role,
            ts,
            t_result: tResult,
            t_cursor: tCursor,
            t_scroll_start: tScrollStart,
            t_scroll_settled: ts,
            cursor,
            desiredScroll: targetDesiredScroll,
            scrollTop: afterScrollTop,
            missStreak,
            mode,
          });
        }
      }
    }

    lastObservedScrollTop = afterScrollTop;
  };

  return { observe, reset };
}
