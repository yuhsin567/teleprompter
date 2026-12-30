import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TELEMETRY_BUFFER_LIMIT,
  TELEMETRY_EVENT_NAME,
  clearTelemetry,
  createScrollTelemetryTracker,
  getLatestTelemetryEvent,
  getTelemetryEvents,
  installTelemetryGlobal,
  isTelemetryEnabled,
  measurePayloadBytes,
  recordTelemetry,
  resolveTelemetryEnabled,
  subscribeTelemetry,
} from './telemetry';

describe('telemetry utility', () => {
  beforeEach(() => {
    clearTelemetry();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearTelemetry();
  });

  it('respects explicit window.__FLOWPROMPT_TELEMETRY_ENABLED__ toggle and installs read-only global API', () => {
    const dispatched: CustomEvent[] = [];
    const mockWindow = {
      location: { search: '' },
      dispatchEvent: (ev: Event) => {
        dispatched.push(ev as CustomEvent);
        return true;
      },
      __FLOWPROMPT_TELEMETRY_ENABLED__: undefined as boolean | undefined,
      __FLOWPROMPT_TELEMETRY__: undefined as Window['__FLOWPROMPT_TELEMETRY__'],
    };

    vi.stubGlobal('window', mockWindow);
    installTelemetryGlobal();

    // Enabled by default in Vitest (MODE === 'test')
    expect(isTelemetryEnabled()).toBe(true);
    expect(mockWindow.__FLOWPROMPT_TELEMETRY__?.isEnabled()).toBe(true);

    // Explicit disable blocks all recording and event dispatches
    mockWindow.__FLOWPROMPT_TELEMETRY_ENABLED__ = false;
    expect(isTelemetryEnabled()).toBe(false);
    expect(
      recordTelemetry({
        type: 'speech_result',
        role: 'host',
        t_result: 100,
        cursor: 0,
        scrollTop: 0,
        missStreak: 0,
      })
    ).toBeNull();
    expect(getTelemetryEvents()).toHaveLength(0);
    expect(dispatched).toHaveLength(0);

    // Explicit enable resumes recording and CustomEvent dispatch
    mockWindow.__FLOWPROMPT_TELEMETRY_ENABLED__ = true;
    const ev = recordTelemetry({
      type: 'cursor_update',
      role: 'host',
      t_result: 100,
      t_cursor: 102,
      cursor: 5,
      scrollTop: 40,
      missStreak: 0,
      matched: true,
    });
    expect(ev).not.toBeNull();
    expect(mockWindow.__FLOWPROMPT_TELEMETRY__?.getLatest()?.cursor).toBe(5);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].type).toBe(TELEMETRY_EVENT_NAME);
    expect(dispatched[0].detail.cursor).toBe(5);
  });

  it('enforces fixed ring buffer capacity and returns chronological snapshots', () => {
    const total = TELEMETRY_BUFFER_LIMIT + 150;
    for (let i = 0; i < total; i++) {
      recordTelemetry({
        type: 'cursor_update',
        role: 'host',
        cursor: i,
        ts: i,
      });
    }

    const events = getTelemetryEvents();
    expect(events).toHaveLength(TELEMETRY_BUFFER_LIMIT);
    expect(events[0].cursor).toBe(150);
    expect(events[events.length - 1].cursor).toBe(total - 1);
    expect(getLatestTelemetryEvent()?.cursor).toBe(total - 1);
    expect(Object.isFrozen(events[0])).toBe(true);

    clearTelemetry();
    expect(getTelemetryEvents()).toHaveLength(0);
    expect(getLatestTelemetryEvent()).toBeNull();
  });

  it('notifies subscribers safely and supports unsubscribe', () => {
    const received: number[] = [];
    const unsubGood = subscribeTelemetry((e) => {
      if (e.cursor !== undefined) received.push(e.cursor);
    });
    const unsubThrowing = subscribeTelemetry(() => {
      throw new Error('subscriber bug');
    });

    recordTelemetry({ type: 'cursor_update', role: 'host', cursor: 10 });
    expect(received).toEqual([10]);

    unsubGood();
    unsubThrowing();

    recordTelemetry({ type: 'cursor_update', role: 'host', cursor: 20 });
    expect(received).toEqual([10]);
  });

  it('computes accurate UTF-8 byte length for JSON payloads', () => {
    const payload = { kind: 'state', payload: { text: '你好世界', cursor: 12 } };
    const expected = new TextEncoder().encode(JSON.stringify(payload)).byteLength;
    expect(measurePayloadBytes(payload)).toBe(expected);
    expect(measurePayloadBytes(payload)).toBeGreaterThan(JSON.stringify(payload).length);
  });

  it('tracks scroll_start and scroll_settled accurately without re-triggering on the same target', () => {
    const tracker = createScrollTelemetryTracker('host');

    // Frame 1: target jumps to 100px, scrollTop moves 0 -> 14px
    tracker.observe({
      desiredScroll: 100,
      prevScrollTop: 0,
      afterScrollTop: 14,
      maxScroll: 1000,
      cursor: 12,
      missStreak: 0,
      mode: 'voice',
      cycleId: 1,
      t_result: 1000,
      t_cursor: 1002,
      now: 1016,
    });

    // Frame 2: midway at 60px (not settled yet)
    tracker.observe({
      desiredScroll: 100,
      prevScrollTop: 14,
      afterScrollTop: 60,
      maxScroll: 1000,
      cursor: 12,
      missStreak: 0,
      mode: 'voice',
      cycleId: 1,
      t_result: 1000,
      t_cursor: 1002,
      now: 1032,
    });

    // Frame 3: converges to 96px (error 4px < 5% of 100px)
    tracker.observe({
      desiredScroll: 100,
      prevScrollTop: 60,
      afterScrollTop: 96,
      maxScroll: 1000,
      cursor: 12,
      missStreak: 0,
      mode: 'voice',
      cycleId: 1,
      t_result: 1000,
      t_cursor: 1002,
      now: 1350,
    });

    // Frame 4: still damping 96 -> 98 for the SAME target (must NOT re-trigger)
    tracker.observe({
      desiredScroll: 100,
      prevScrollTop: 96,
      afterScrollTop: 98,
      maxScroll: 1000,
      cursor: 12,
      missStreak: 0,
      mode: 'voice',
      cycleId: 1,
      t_result: 1000,
      t_cursor: 1002,
      now: 1366,
    });

    const events = getTelemetryEvents();
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: 'scroll_start',
      role: 'host',
      t_result: 1000,
      t_cursor: 1002,
      t_scroll_start: 1016,
      cursor: 12,
      desiredScroll: 100,
      scrollTop: 14,
      missStreak: 0,
    });
    expect(events[1]).toMatchObject({
      type: 'scroll_settled',
      role: 'host',
      t_result: 1000,
      t_cursor: 1002,
      t_scroll_start: 1016,
      t_scroll_settled: 1350,
      cursor: 12,
      desiredScroll: 100,
      scrollTop: 96,
      missStreak: 0,
    });
  });

  it('settles small scroll moves when remaining error reaches <= 0.6px', () => {
    const tracker = createScrollTelemetryTracker('mirror');

    // Target 5px away; moves 0 -> 4.5px (remaining 0.5px <= 0.6px)
    tracker.observe({
      desiredScroll: 5,
      prevScrollTop: 0,
      afterScrollTop: 4.5,
      maxScroll: 500,
      cursor: 3,
      mode: 'voice',
      cycleId: 2,
      t_cursor: 2000,
      now: 2016,
    });

    const events = getTelemetryEvents();
    expect(events.map((e) => e.type)).toEqual(['scroll_start', 'scroll_settled']);
    expect(events[1]).toMatchObject({
      role: 'mirror',
      t_cursor: 2000,
      t_scroll_start: 2016,
      t_scroll_settled: 2016,
      desiredScroll: 5,
      scrollTop: 4.5,
    });
  });

  it('defaults off in production unless ?telemetry=1 or window flag is set', () => {
    const mockWindow = {
      location: { search: '' },
      __FLOWPROMPT_TELEMETRY_ENABLED__: undefined as boolean | undefined,
    };
    vi.stubGlobal('window', mockWindow);

    // Production without query or flag -> disabled
    expect(resolveTelemetryEnabled(false)).toBe(false);

    // Production with ?telemetry=1 -> enabled
    mockWindow.location.search = '?foo=1&telemetry=1';
    expect(resolveTelemetryEnabled(false)).toBe(true);

    // Production with ?telemetry=0 -> disabled
    mockWindow.location.search = '?telemetry=0';
    expect(resolveTelemetryEnabled(false)).toBe(false);

    // Explicit window flag overrides URL
    mockWindow.__FLOWPROMPT_TELEMETRY_ENABLED__ = true;
    expect(resolveTelemetryEnabled(false)).toBe(true);

    mockWindow.location.search = '?telemetry=1';
    mockWindow.__FLOWPROMPT_TELEMETRY_ENABLED__ = false;
    expect(resolveTelemetryEnabled(false)).toBe(false);
  });
});
