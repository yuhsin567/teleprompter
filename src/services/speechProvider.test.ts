import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSpeechProvider } from './speechProvider';

class MockSpeechRecognition {
  static instances: MockSpeechRecognition[] = [];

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
    this.onstart?.({} as Event);
  }

  abort() {
    this.aborted = true;
    this.onend?.({} as Event);
  }

  stop() {
    this.stopped = true;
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
}

describe('WebSpeechProvider.resetContext', () => {
  beforeEach(() => {
    MockSpeechRecognition.instances = [];
    vi.stubGlobal('window', {
      SpeechRecognition: MockSpeechRecognition,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('flushes prior finalized chunks and restarts cleanly so backward clicks resume listening', () => {
    const provider = new WebSpeechProvider();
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

  it('aborts cleanly on stop and recovers cleanly on rapid stop/start toggle', async () => {
    vi.useFakeTimers();
    try {
      const provider = new WebSpeechProvider();
      const received: string[] = [];

      provider.start('zh-TW', {
        onResult: (evt) => received.push(evt.combinedTranscript),
        onStatusChange: () => {},
      });
      const first = MockSpeechRecognition.instances[0];
      provider.stop();
      expect(first.aborted).toBe(true);

      // Immediate rapid restart (common iPad toggle pattern)
      provider.start('zh-TW', {
        onResult: (evt) => received.push(evt.combinedTranscript),
        onStatusChange: () => {},
      });
      vi.advanceTimersByTime(200);

      expect(MockSpeechRecognition.instances).toHaveLength(2);
      const second = MockSpeechRecognition.instances[1];
      expect(second.started).toBe(true);

      second.emitResult('測試重啟收音正常', false);
      expect(received).toEqual(['測試重啟收音正常']);
      provider.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
