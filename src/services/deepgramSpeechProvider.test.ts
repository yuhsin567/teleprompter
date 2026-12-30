import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeepgramSpeechProvider,
  buildDeepgramWebSocketUrl,
} from './deepgramSpeechProvider';

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readonly protocols: string | string[] | undefined;
  readyState = MockWebSocket.OPEN;
  sent: Array<string | ArrayBuffer> = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
    MockWebSocket.instances.push(this);
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
  }

  triggerOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  triggerClose(code = 1006): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code });
  }

  emitTranscript(payload: {
    transcript: string;
    is_final?: boolean;
    start?: number;
    duration?: number;
  }): void {
    this.onmessage?.({
      data: JSON.stringify({
        is_final: payload.is_final ?? false,
        start: payload.start,
        duration: payload.duration,
        channel: {
          alternatives: [{ transcript: payload.transcript }],
        },
      }),
    });
  }
}

class MockAudioWorkletNode {
  static instances: MockAudioWorkletNode[] = [];
  readonly name: string;
  port = {
    onmessage: null as ((event: MessageEvent) => void) | null,
  };
  disconnected = false;
  connectedTo: unknown[] = [];

  constructor(_ctx: unknown, name: string) {
    this.name = name;
    MockAudioWorkletNode.instances.push(this);
  }

  connect(dest: unknown): void {
    this.connectedTo.push(dest);
  }

  disconnect(): void {
    this.disconnected = true;
  }

  emitPcm(samples: Int16Array): void {
    this.port.onmessage?.({ data: samples.buffer } as MessageEvent);
  }
}

interface MockScriptProcessor {
  bufferSize: number;
  onaudioprocess: ((ev: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

function createMockAudioContextClass(options: {
  supportWorklet: boolean;
  failAddModule?: boolean;
}) {
  const createdScriptProcessors: MockScriptProcessor[] = [];
  const addModuleSpy = vi.fn(async () => {
    if (options.failAddModule) {
      throw new Error('worklet module load failed');
    }
  });

  class MockAudioContext {
    sampleRate = 48000;
    state = 'running';
    destination = { kind: 'destination' };
    audioWorklet = options.supportWorklet ? { addModule: addModuleSpy } : undefined;

    resume = vi.fn(async () => {
      this.state = 'running';
    });

    close = vi.fn(async () => {
      this.state = 'closed';
    });

    createMediaStreamSource = vi.fn(() => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
    }));

    createScriptProcessor = vi.fn((bufferSize: number) => {
      const proc: MockScriptProcessor = {
        bufferSize,
        onaudioprocess: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      createdScriptProcessors.push(proc);
      return proc;
    });
  }

  return { MockAudioContext, addModuleSpy, createdScriptProcessors };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('DeepgramSpeechProvider', () => {
  const createObjectURLSpy = vi.fn(() => 'blob:flowprompt-worklet-1');
  const revokeObjectURLSpy = vi.fn();

  beforeEach(() => {
    MockWebSocket.instances = [];
    MockAudioWorkletNode.instances = [];
    createObjectURLSpy.mockClear();
    revokeObjectURLSpy.mockClear();

    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.stubGlobal('AudioWorkletNode', MockAudioWorkletNode);
    vi.spyOn(URL, 'createObjectURL').mockImplementation(createObjectURLSpy);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revokeObjectURLSpy);
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: vi.fn() }],
        })),
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('builds WebSocket URL with smart_format=false and endpointing=200', () => {
    const urlStr = buildDeepgramWebSocketUrl('zh-TW');
    const parsed = new URL(urlStr);
    expect(parsed.origin + parsed.pathname).toBe('wss://api.deepgram.com/v1/listen');
    expect(parsed.searchParams.get('model')).toBe('nova-2');
    expect(parsed.searchParams.get('language')).toBe('zh-TW');
    expect(parsed.searchParams.get('encoding')).toBe('linear16');
    expect(parsed.searchParams.get('sample_rate')).toBe('16000');
    expect(parsed.searchParams.get('interim_results')).toBe('true');
    expect(parsed.searchParams.get('smart_format')).toBe('false');
    expect(parsed.searchParams.get('endpointing')).toBe('200');
  });

  it('uses AudioWorklet via inline Blob URL, streams PCM buffers, and revokes the Blob URL', async () => {
    const { MockAudioContext, addModuleSpy, createdScriptProcessors } =
      createMockAudioContextClass({ supportWorklet: true });

    vi.stubGlobal('window', {
      AudioContext: MockAudioContext,
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });

    const provider = new DeepgramSpeechProvider('dg-test-key');
    const statuses: string[] = [];
    provider.start('zh-TW', {
      onResult: () => {},
      onStatusChange: (s) => statuses.push(s),
    });
    await flushPromises();

    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(addModuleSpy).toHaveBeenCalledWith('blob:flowprompt-worklet-1');
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:flowprompt-worklet-1');
    expect(MockWebSocket.instances).toHaveLength(1);

    const ws = MockWebSocket.instances[0];
    expect(ws.url).toContain('smart_format=false');
    expect(ws.url).toContain('endpointing=200');

    ws.triggerOpen();
    expect(provider.getCaptureMode()).toBe('worklet');
    expect(MockAudioWorkletNode.instances).toHaveLength(1);
    expect(createdScriptProcessors).toHaveLength(0);

    // Transfer Int16 PCM frame from worklet port -> WebSocket
    const frame = new Int16Array([100, -200, 300, -400]);
    MockAudioWorkletNode.instances[0].emitPcm(frame);
    expect(ws.sent).toHaveLength(1);
    expect(ws.sent[0]).toBeInstanceOf(ArrayBuffer);
    expect((ws.sent[0] as ArrayBuffer).byteLength).toBe(frame.byteLength);

    provider.stop();
    expect(MockAudioWorkletNode.instances[0].disconnected).toBe(true);
  });

  it('automatically falls back to ScriptProcessorNode(2048, 1, 1) when AudioWorklet is unavailable or fails to load', async () => {
    for (const scenario of [
      { supportWorklet: false, failAddModule: false },
      { supportWorklet: true, failAddModule: true },
    ]) {
      MockWebSocket.instances = [];
      MockAudioWorkletNode.instances = [];
      const { MockAudioContext, createdScriptProcessors } =
        createMockAudioContextClass(scenario);

      vi.stubGlobal('window', {
        AudioContext: MockAudioContext,
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      });

      const provider = new DeepgramSpeechProvider('dg-test-key');
      provider.start('zh-TW', {
        onResult: () => {},
        onStatusChange: () => {},
      });
      await flushPromises();

      const ws = MockWebSocket.instances[0];
      ws.triggerOpen();

      expect(provider.getCaptureMode()).toBe('script-processor');
      expect(createdScriptProcessors).toHaveLength(1);
      expect(createdScriptProcessors[0].bufferSize).toBe(2048);

      // Simulate audio callback -> Int16 PCM sent over WebSocket
      const input = new Float32Array(2048).fill(0.25);
      createdScriptProcessors[0].onaudioprocess?.({
        inputBuffer: { getChannelData: () => input },
      });
      expect(ws.sent).toHaveLength(1);
      expect(ws.sent[0]).toBeInstanceOf(ArrayBuffer);

      provider.stop();
    }
  });

  it('filters residual pre-countdown interim & audio-offset noise via clearBufferOnly() watermark without restarting socket', async () => {
    const { MockAudioContext } = createMockAudioContextClass({ supportWorklet: true });
    vi.stubGlobal('window', {
      AudioContext: MockAudioContext,
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });

    const provider = new DeepgramSpeechProvider('dg-test-key');
    const received: string[] = [];
    provider.start('zh-TW', {
      onResult: (evt) => received.push(evt.combinedTranscript),
      onStatusChange: () => {},
    });
    await flushPromises();

    const ws = MockWebSocket.instances[0];
    ws.triggerOpen();

    // During 3-2-1 countdown, residual noise arrives
    ws.emitTranscript({ transcript: '三二一', is_final: false, start: 0.2, duration: 0.8 });
    received.length = 0; // PrompterView mutes callbacks while countdown > 0

    // Countdown hits 0 -> mark watermark (socket must stay open & not reconnect)
    provider.clearBufferOnly();
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(ws.readyState).toBe(MockWebSocket.OPEN);

    // 1. Late in-flight packet covering strictly pre-countdown audio span -> ignored
    ws.emitTranscript({ transcript: '三二一', is_final: false, start: 0.2, duration: 0.8 });
    expect(received).toHaveLength(0);

    // 2. Extended interim carrying pre-countdown prefix -> prefix stripped cleanly
    ws.emitTranscript({
      transcript: '三二一 哈囉大家好',
      is_final: false,
      start: 0.2,
      duration: 1.9,
    });
    expect(received).toEqual(['哈囉大家好']);

    // 3. Fresh post-countdown final utterance passes through untouched
    ws.emitTranscript({
      transcript: '歡迎回到今天的節目',
      is_final: true,
      start: 2.2,
      duration: 1.5,
    });
    expect(received).toEqual(['哈囉大家好', '歡迎回到今天的節目']);

    provider.stop();
  });

  it('resets countdown audio watermark on WebSocket reconnect so post-reconnect opening words at 0.0s are never dropped', async () => {
    vi.useFakeTimers();
    const { MockAudioContext } = createMockAudioContextClass({ supportWorklet: true });
    vi.stubGlobal('window', {
      AudioContext: MockAudioContext,
      setInterval: (...args: Parameters<typeof setInterval>) => globalThis.setInterval(...args),
      clearInterval: (...args: Parameters<typeof clearInterval>) =>
        globalThis.clearInterval(...args),
      setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
      clearTimeout: (...args: Parameters<typeof clearTimeout>) =>
        globalThis.clearTimeout(...args),
    });

    const provider = new DeepgramSpeechProvider('dg-test-key');
    const received: string[] = [];
    provider.start('zh-TW', {
      onResult: (evt) => received.push(evt.combinedTranscript),
      onStatusChange: () => {},
    });
    await flushPromises();

    const firstWs = MockWebSocket.instances[0];
    firstWs.triggerOpen();

    // Receive audio up to 3.0s and set countdown watermark at 3.0s
    firstWs.emitTranscript({
      transcript: '倒數準備中',
      is_final: false,
      start: 2.0,
      duration: 1.0,
    });
    received.length = 0;
    provider.clearBufferOnly();

    // Simulate transient network drop -> schedules automatic reconnect after 800ms
    firstWs.triggerClose(1006);
    vi.advanceTimersByTime(850);
    await flushPromises();

    expect(MockWebSocket.instances).toHaveLength(2);
    const reconnectedWs = MockWebSocket.instances[1];
    reconnectedWs.triggerOpen();

    // New Deepgram WebSocket resets its timeline back to 0.0s; first sentence MUST be dispatched
    reconnectedWs.emitTranscript({
      transcript: '重連後第一句話',
      is_final: false,
      start: 0.0,
      duration: 0.8,
    });
    expect(received).toEqual(['重連後第一句話']);

    provider.stop();
  });
});
