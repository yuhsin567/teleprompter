import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APPLE_RECONNECT_BASE_DELAY_MS,
  APPLE_RECONNECT_MAX_DELAY_MS,
  APPLE_WATCHDOG_BACKOFF_MS,
  APPLE_WATCHDOG_INITIAL_MS,
  DESKTOP_RECONNECT_DELAY_MS,
  DESKTOP_WATCHDOG_BACKOFF_MS,
  DESKTOP_WATCHDOG_INITIAL_MS,
  WebSpeechProvider,
  computeReconnectDelayMs,
  computeWatchdogTimeoutMs,
  stripWatermarkPrefix,
} from './speechProvider';

class MockSpeechRecognition {
  static instances: MockSpeechRecognition[] = [];
  static autoEmitStart = true;

  continuous = false;
  interimResults = false;
  lang = '';
  maxAlternatives = 1;
  onstart: ((ev: Event) => void) | null = null;
  onend: ((ev: Event) => void) | null = null;
  onerror: ((ev: { error: string; message?: string }) => void) | null = null;
  onresult: ((ev: unknown) => void) | null = null;
  started = false;
  aborted = false;
  stopped = false;

  constructor() {
    MockSpeechRecognition.instances.push(this);
  }

  start() {
    this.started = true;
    if (MockSpeechRecognition.autoEmitStart) {
      this.onstart?.({} as Event);
    }
  }

  abort() {
    this.aborted = true;
    this.onend?.({} as Event);
  }

  stop() {
    this.stopped = true;
    this.onend?.({} as Event);
  }

  emitEnd() {
    this.onend?.({} as Event);
  }

  emitResult(transcript: string, isFinal: boolean) {
    this.onresult?.({
      resultIndex: 0,
      results: [
        {
          isFinal,
          length: 1,
          0: { transcript, confidence: 0.95 },
        },
      ],
    });
  }

  emitMultiResult(
    resultIndex: number,
    entries: Array<{ transcript: string; isFinal: boolean }>
  ) {
    this.onresult?.({
      resultIndex,
      results: entries.map((entry) => ({
        isFinal: entry.isFinal,
        length: 1,
        0: { transcript: entry.transcript, confidence: 0.95 },
      })),
    });
  }
}

describe('platform-split reconnect & watchdog pure calculators', () => {
  it('computes fast 70ms desktop reconnect and conservative 140ms + exponential backoff for iPad/Apple mobile', () => {
    expect(DESKTOP_RECONNECT_DELAY_MS).toBeGreaterThanOrEqual(60);
    expect(DESKTOP_RECONNECT_DELAY_MS).toBeLessThanOrEqual(80);
    expect(computeReconnectDelayMs(false, 0)).toBe(70);
    expect(computeReconnectDelayMs(false, 3)).toBe(70);

    expect(APPLE_RECONNECT_BASE_DELAY_MS).toBeGreaterThanOrEqual(120);
    expect(APPLE_RECONNECT_BASE_DELAY_MS).toBeLessThanOrEqual(160);
    expect(computeReconnectDelayMs(true, 0)).toBe(140);
    expect(computeReconnectDelayMs(true, 1)).toBe(280);
    expect(computeReconnectDelayMs(true, 2)).toBe(560);
    expect(computeReconnectDelayMs(true, 3)).toBe(1120);
    expect(computeReconnectDelayMs(true, 4)).toBe(APPLE_RECONNECT_MAX_DELAY_MS);
    expect(computeReconnectDelayMs(true, 10)).toBe(1200);
  });

  it('computes platform-split watchdog timeouts with backoff', () => {
    expect(computeWatchdogTimeoutMs(false, 0)).toBe(DESKTOP_WATCHDOG_INITIAL_MS);
    expect(computeWatchdogTimeoutMs(false, 1)).toBe(DESKTOP_WATCHDOG_BACKOFF_MS);
    expect(computeWatchdogTimeoutMs(true, 0)).toBe(APPLE_WATCHDOG_INITIAL_MS);
    expect(computeWatchdogTimeoutMs(true, 1)).toBe(APPLE_WATCHDOG_BACKOFF_MS);
  });

  it('strips pre-countdown watermark prefixes cleanly without dropping new speech', () => {
    expect(stripWatermarkPrefix('三二一', '三二一')).toBe('');
    expect(stripWatermarkPrefix('三二', '三二一')).toBe('');
    expect(stripWatermarkPrefix('三二一 哈囉大家好', '三二一')).toBe('哈囉大家好');
    expect(stripWatermarkPrefix('三二衣哈囉', '三二一')).toBe('哈囉');
    expect(stripWatermarkPrefix('哈囉大家好', '三二一')).toBe('哈囉大家好');
  });
});

describe('WebSpeechProvider', () => {
  beforeEach(() => {
    MockSpeechRecognition.instances = [];
    MockSpeechRecognition.autoEmitStart = true;
    vi.stubGlobal('window', {
      SpeechRecognition: MockSpeechRecognition,
      setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
      clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('flushes prior finalized chunks and restarts cleanly so backward clicks resume listening', () => {
    const provider = new WebSpeechProvider({ isAppleMobile: () => false });
    const received: string[] = [];
    const statuses: string[] = [];

    provider.start('zh-TW', {
      onResult: (evt) => received.push(evt.combinedTranscript),
      onStatusChange: (status) => statuses.push(status),
    });

    expect(MockSpeechRecognition.instances).toHaveLength(1);
    const first = MockSpeechRecognition.instances[0];

    first.emitResult('第三點把最後的品質把關留給自己', true);
    expect(received).toEqual(['第三點把最後的品質把關留給自己']);

    // Simulate user clicking backwards while voice tracking is active
    provider.resetContext();

    expect(first.aborted).toBe(true);
    expect(MockSpeechRecognition.instances).toHaveLength(2);
    const second = MockSpeechRecognition.instances[1];
    expect(second.started).toBe(true);

    // Late event from aborted recognizer must be ignored
    first.emitResult('舊句子的延遲結果', true);
    expect(received).toHaveLength(1);

    // Fresh speech from the clicked-back position should have zero stale prefix
    second.emitResult('哈囉大家好', false);
    expect(received).toEqual(['第三點把最後的品質把關留給自己', '哈囉大家好']);
    expect(statuses[statuses.length - 1]).toBe('listening');

    provider.stop();
  });

  it('preserves abort() on stop and 160ms rapid stop/start toggle cooldown', () => {
    vi.useFakeTimers();
    const provider = new WebSpeechProvider({ isAppleMobile: () => true });
    const received: string[] = [];

    provider.start('zh-TW', {
      onResult: (evt) => received.push(evt.combinedTranscript),
      onStatusChange: () => {},
    });
    vi.advanceTimersByTime(500);
    const first = MockSpeechRecognition.instances[0];
    provider.stop();
    expect(first.aborted).toBe(true);
    expect(first.stopped).toBe(false);

    // Immediate rapid restart (common iPad toggle pattern) must wait for 160ms cooldown
    provider.start('zh-TW', {
      onResult: (evt) => received.push(evt.combinedTranscript),
      onStatusChange: () => {},
    });
    vi.advanceTimersByTime(100);
    expect(MockSpeechRecognition.instances).toHaveLength(1);

    vi.advanceTimersByTime(70);
    expect(MockSpeechRecognition.instances).toHaveLength(2);
    const second = MockSpeechRecognition.instances[1];
    expect(second.started).toBe(true);

    second.emitResult('測試重啟收音正常', false);
    expect(received).toEqual(['測試重啟收音正常']);
    provider.stop();
  });

  it('reconnects in 70ms on desktop after onend', () => {
    vi.useFakeTimers();
    const provider = new WebSpeechProvider({ isAppleMobile: () => false });
    provider.start('zh-TW', {
      onResult: () => {},
      onStatusChange: () => {},
    });

    expect(MockSpeechRecognition.instances).toHaveLength(1);
    MockSpeechRecognition.instances[0].emitEnd();

    vi.advanceTimersByTime(60);
    expect(MockSpeechRecognition.instances).toHaveLength(1);

    vi.advanceTimersByTime(15);
    expect(MockSpeechRecognition.instances).toHaveLength(2);

    provider.stop();
  });

  it('uses conservative 140ms -> 280ms -> 560ms exponential backoff on iPad and resets immediately after a speech result', () => {
    vi.useFakeTimers();
    const provider = new WebSpeechProvider({ isAppleMobile: () => true });
    provider.start('zh-TW', {
      onResult: () => {},
      onStatusChange: () => {},
    });

    // Empty onend #1 -> 140ms
    MockSpeechRecognition.instances[0].emitEnd();
    vi.advanceTimersByTime(130);
    expect(MockSpeechRecognition.instances).toHaveLength(1);
    vi.advanceTimersByTime(15);
    expect(MockSpeechRecognition.instances).toHaveLength(2);

    // Empty onend #2 -> 280ms
    MockSpeechRecognition.instances[1].emitEnd();
    vi.advanceTimersByTime(270);
    expect(MockSpeechRecognition.instances).toHaveLength(2);
    vi.advanceTimersByTime(15);
    expect(MockSpeechRecognition.instances).toHaveLength(3);

    // Empty onend #3 -> 560ms
    MockSpeechRecognition.instances[2].emitEnd();
    vi.advanceTimersByTime(550);
    expect(MockSpeechRecognition.instances).toHaveLength(3);
    vi.advanceTimersByTime(15);
    expect(MockSpeechRecognition.instances).toHaveLength(4);

    // Receive valid speech result -> streak immediately resets to 0
    MockSpeechRecognition.instances[3].emitResult('哈囉大家好', false);
    MockSpeechRecognition.instances[3].emitEnd();
    vi.advanceTimersByTime(130);
    expect(MockSpeechRecognition.instances).toHaveLength(4);
    vi.advanceTimersByTime(15);
    expect(MockSpeechRecognition.instances).toHaveLength(5);

    provider.stop();
  });

  it('uses platform-split watchdog with backoff when onstart never fires', () => {
    vi.useFakeTimers();
    MockSpeechRecognition.autoEmitStart = false;

    const ipadProvider = new WebSpeechProvider({ isAppleMobile: () => true });
    ipadProvider.start('zh-TW', {
      onResult: () => {},
      onStatusChange: () => {},
    });
    expect(MockSpeechRecognition.instances).toHaveLength(1);

    // First iPad watchdog timeout at 1800ms
    vi.advanceTimersByTime(1750);
    expect(MockSpeechRecognition.instances).toHaveLength(1);
    vi.advanceTimersByTime(60);
    expect(MockSpeechRecognition.instances[0].aborted).toBe(true);
    expect(MockSpeechRecognition.instances).toHaveLength(2);

    // Second consecutive iPad watchdog backs off to 2500ms
    vi.advanceTimersByTime(2450);
    expect(MockSpeechRecognition.instances).toHaveLength(2);
    vi.advanceTimersByTime(60);
    expect(MockSpeechRecognition.instances[1].aborted).toBe(true);
    expect(MockSpeechRecognition.instances).toHaveLength(3);

    ipadProvider.stop();
  });

  it('filters pre-countdown residual interim & final results via clearBufferOnly() watermark without aborting recognizer', () => {
    const provider = new WebSpeechProvider({ isAppleMobile: () => true });
    const received: string[] = [];

    provider.start('zh-TW', {
      onResult: (evt) => received.push(evt.combinedTranscript),
      onStatusChange: () => {},
    });
    const rec = MockSpeechRecognition.instances[0];

    // Pre-countdown finalized chunk at index 0 + active interim noise at index 1
    rec.emitMultiResult(0, [
      { transcript: '測試麥克風', isFinal: true },
      { transcript: '三二一', isFinal: false },
    ]);
    received.length = 0; // Muted by PrompterView during countdown

    // Countdown hits 0: flush watermark without restarting/aborting iPad AVAudioSession
    provider.clearBufferOnly();
    expect(rec.aborted).toBe(false);
    expect(MockSpeechRecognition.instances).toHaveLength(1);

    // Same pre-countdown interim noise re-emits -> completely ignored
    rec.emitMultiResult(0, [
      { transcript: '測試麥克風', isFinal: true },
      { transcript: '三二一', isFinal: false },
    ]);
    expect(received).toHaveLength(0);

    // Recognizer extends index 1 with actual first sentence -> stale prefix stripped cleanly
    rec.emitMultiResult(1, [
      { transcript: '測試麥克風', isFinal: true },
      { transcript: '三二一 哈囉大家好', isFinal: false },
    ]);
    expect(received).toEqual(['哈囉大家好']);

    // Next fresh utterance at index 2 passes through cleanly
    rec.emitMultiResult(2, [
      { transcript: '測試麥克風', isFinal: true },
      { transcript: '三二一 哈囉大家好', isFinal: true },
      { transcript: '歡迎回到頻道', isFinal: false },
    ]);
    expect(received).toEqual(['哈囉大家好', '歡迎回到頻道']);

    provider.stop();
  });
});
