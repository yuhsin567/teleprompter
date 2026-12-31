import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteMessage, RemoteSyncState } from '../types/remote';
import {
  clearTelemetry,
  getTelemetryEvents,
  measurePayloadBytes,
} from '../utils/telemetry';

const { FakePeer, mockPeerRegistry } = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;

  class FakeEmitter {
    private handlers = new Map<string, Set<Handler>>();

    on(event: string, fn: Handler): this {
      let set = this.handlers.get(event);
      if (!set) {
        set = new Set();
        this.handlers.set(event, set);
      }
      set.add(fn);
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      const set = this.handlers.get(event);
      if (!set) return;
      for (const fn of [...set]) {
        fn(...args);
      }
    }
  }

  class FakeDataConnection extends FakeEmitter {
    open = false;
    sent: RemoteMessage[] = [];
    partner: FakeDataConnection | null = null;
    closed = false;

    send(data: RemoteMessage): void {
      if (!this.open) return;
      // Deep-clone via JSON round-trip to faithfully mimic WebRTC serialization
      const serialized = JSON.parse(JSON.stringify(data)) as RemoteMessage;
      this.sent.push(serialized);
      this.partner?.emit('data', serialized);
    }

    close(): void {
      if (this.closed) return;
      this.closed = true;
      this.open = false;
      this.emit('close');
      if (this.partner && !this.partner.closed) {
        this.partner.closed = true;
        this.partner.open = false;
        this.partner.emit('close');
      }
    }
  }

  const registry = new Map<string, FakePeer>();

  class FakePeer extends FakeEmitter {
    readonly id: string;
    destroyed = false;

    constructor(idOrOpts?: string | object) {
      super();
      this.id =
        typeof idOrOpts === 'string'
          ? idOrOpts
          : `client-${Math.random().toString(36).slice(2, 8)}`;
      registry.set(this.id, this);
      queueMicrotask(() => {
        if (!this.destroyed) {
          this.emit('open', this.id);
        }
      });
    }

    connect(targetPeerId: string): FakeDataConnection {
      const clientConn = new FakeDataConnection();
      const hostConn = new FakeDataConnection();
      clientConn.partner = hostConn;
      hostConn.partner = clientConn;

      const targetHost = registry.get(targetPeerId);
      queueMicrotask(() => {
        if (this.destroyed || !targetHost || targetHost.destroyed) return;
        targetHost.emit('connection', hostConn);
        hostConn.open = true;
        clientConn.open = true;
        hostConn.emit('open');
        clientConn.emit('open');
      });

      return clientConn;
    }

    reconnect(): void {}

    destroy(): void {
      this.destroyed = true;
      registry.delete(this.id);
    }
  }

  return { FakePeer, mockPeerRegistry: registry };
});

vi.mock('peerjs', () => ({
  default: FakePeer,
}));

import {
  LEGACY_STATE_THROTTLE_MS,
  RemoteClientSession,
  RemoteHostSession,
  TRANSCRIPT_THROTTLE_MS,
  buildCursorTickMessage,
  roomCodeToPeerId,
} from './remoteSync';

function makeLongScriptState(overrides: Partial<RemoteSyncState> = {}): RemoteSyncState {
  // > 2,000 Traditional Chinese characters (~7,400+ UTF-8 bytes in full JSON state)
  const paragraph =
    '今天我們來深度實測多機同步提詞系統在長講稿情境下的延遲與封包體積表現，確保每一台副螢幕都能即時流暢對齊講者的每一句話。';
  const longContent = Array.from({ length: 42 }, (_, idx) => `第${idx + 1}段：${paragraph}`).join(
    '\n'
  );
  return {
    title: 'S10 超長講稿多機實測',
    content: longContent,
    cursor: 0,
    speakableCount: 2400,
    mode: 'voice',
    isRunning: true,
    speechStatus: 'listening',
    fontSize: 52,
    lineHeight: 1.6,
    autoScrollSpeed: 65,
    mirrorHorizontal: false,
    mirrorVertical: false,
    contentWidth: 78,
    guideLinePosition: 34,
    theme: 'obsidian',
    showReadingGuide: true,
    dimReadText: true,
    scrollLeadLines: 0.8,
    scrollRatio: 0,
    elapsedSec: 0,
    liveTranscript: '',
    isAligned: true,
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('remoteSync lightweight protocol v2 & v8 backward compatibility', () => {
  beforeEach(() => {
    mockPeerRegistry.clear();
    clearTelemetry();
    vi.stubGlobal('window', {
      setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
      clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps cursor-tick serialized UTF-8 payload strictly < 120 bytes even in worst-case values with trackingState', () => {
    const typical = buildCursorTickMessage({
      cursor: 1245,
      ratio: 0.5123456789,
      sec: 420,
      aligned: true,
      running: true,
      mode: 'voice',
      trackingState: 'tracking',
    });
    expect(typical.ratio).toBe(0.5123);
    expect(measurePayloadBytes(typical)).toBeLessThan(120);

    for (const trackingState of [
      'tracking',
      'waiting',
      'catching',
      'reconnecting',
    ] as const) {
      // Worst-case 6-char decimal ratio (0.8888), 6-digit cursor (999999), 5-digit sec (99999),
      // 5-char booleans (false), 6-char mode ("manual"), plus compact trackingState wire code
      const worstCase = buildCursorTickMessage({
        cursor: 999999,
        ratio: 0.88884,
        sec: 99999,
        aligned: false,
        running: false,
        mode: 'manual',
        trackingState,
      });
      expect(measurePayloadBytes(worstCase)).toBeLessThan(120);
    }
  });

  it('negotiates v2 delta protocol with new clients, sends <120B cursor-ticks, merges state, and logs accurate telemetry bytes', async () => {
    const longState = makeLongScriptState();
    expect(longState.content.length).toBeGreaterThan(2000);
    expect(measurePayloadBytes({ kind: 'state', payload: longState })).toBeGreaterThan(7000);

    const receivedStates: RemoteSyncState[] = [];
    const receivedCommands: unknown[] = [];
    let currentState = longState;

    const host = new RemoteHostSession(
      {
        onStatusChange: () => {},
        onCommand: (cmd) => receivedCommands.push(cmd),
        getLatestState: () => currentState,
      },
      'ABC123'
    );
    await flushMicrotasks();

    const client = new RemoteClientSession(
      'ABC123',
      {
        onStatusChange: () => {},
        onState: (state) => receivedStates.push(state),
      },
      { role: 'mirror' }
    );
    await flushMicrotasks();

    // Initial full snapshot delivered on connect
    expect(receivedStates).toHaveLength(1);
    expect(receivedStates[0].content).toBe(longState.content);

    clearTelemetry();

    // Broadcast lightweight cursor tick during voice reading
    currentState = {
      ...currentState,
      cursor: 188,
      scrollRatio: 0.3456,
      elapsedSec: 62,
      isAligned: true,
    };
    host.broadcastCursorTick({
      cursor: 188,
      ratio: 0.3456123,
      sec: 62,
      aligned: true,
      running: true,
      mode: 'voice',
    });

    expect(receivedStates).toHaveLength(2);
    const merged = receivedStates[1];
    expect(merged.cursor).toBe(188);
    expect(merged.scrollRatio).toBe(0.3456);
    expect(merged.elapsedSec).toBe(62);
    expect(merged.isAligned).toBe(true);
    // Script content preserved without re-sending >7KB payload
    expect(merged.content).toBe(longState.content);

    const telemetry = getTelemetryEvents().filter((e) => e.type === 'peer_broadcast');
    expect(telemetry).toHaveLength(1);
    const expectedTickBytes = measurePayloadBytes(
      buildCursorTickMessage({
        cursor: 188,
        ratio: 0.3456123,
        sec: 62,
        aligned: true,
        running: true,
        mode: 'voice',
      })
    );
    expect(telemetry[0].peerPayloadBytes).toBe(expectedTickBytes);
    expect(telemetry[0].peerPayloadBytes!).toBeLessThan(120);
    expect(telemetry[0].peerCount).toBe(1);

    // Client commands still reach Host cleanly
    expect(client.sendCommand({ type: 'jump-token', tokenIndex: 42 })).toBe(true);
    expect(receivedCommands).toEqual([{ type: 'jump-token', tokenIndex: 42 }]);

    client.destroy();
    host.destroy();
  });

  it('auto-downgrades legacy v8 peers (no hello) to full kind:state while simultaneously sending <120B deltas to v2 peers', async () => {
    const longState = makeLongScriptState();
    let currentState = longState;
    const hostCommands: unknown[] = [];

    const host = new RemoteHostSession(
      {
        onStatusChange: () => {},
        onCommand: (cmd) => hostCommands.push(cmd),
        getLatestState: () => currentState,
      },
      'ROOM88'
    );
    await flushMicrotasks();

    // Connect a modern v2 Mirror client
    const v2States: RemoteSyncState[] = [];
    const v2Client = new RemoteClientSession(
      'ROOM88',
      {
        onStatusChange: () => {},
        onState: (s) => v2States.push(s),
      },
      { role: 'mirror' }
    );
    await flushMicrotasks();

    // Connect a legacy v8 peer directly (never sends `hello`, only `request-state` like old cached PWA)
    const legacyPeer = new FakePeer('legacy-v8-ipad');
    await flushMicrotasks();
    const legacyConn = legacyPeer.connect(roomCodeToPeerId('ROOM88'));
    const legacyReceived: RemoteMessage[] = [];
    legacyConn.on('data', (raw) => {
      legacyReceived.push(raw as RemoteMessage);
    });
    await flushMicrotasks();

    // Legacy v8 client sends its initial request-state
    legacyConn.send({ kind: 'command', payload: { type: 'request-state' } });
    // Clear initial handshake messages
    legacyReceived.length = 0;
    clearTelemetry();

    // Now advance voice cursor once
    currentState = { ...currentState, cursor: 512, scrollRatio: 0.25, elapsedSec: 45 };
    host.broadcastCursorTick({
      cursor: 512,
      ratio: 0.25,
      sec: 45,
      aligned: true,
      running: true,
      mode: 'voice',
    });

    // Legacy v8 peer MUST receive full `kind: 'state'` with updated cursor
    expect(legacyReceived).toHaveLength(1);
    expect(legacyReceived[0].kind).toBe('state');
    if (legacyReceived[0].kind === 'state') {
      expect(legacyReceived[0].payload.cursor).toBe(512);
      expect(legacyReceived[0].payload.content).toBe(longState.content);
    }

    // Modern v2 peer received updated cursor via lightweight delta
    expect(v2States[v2States.length - 1].cursor).toBe(512);

    // Telemetry records BOTH the <120B v2 delta broadcast AND the legacy v8 full state broadcast accurately
    const broadcastEvents = getTelemetryEvents().filter((e) => e.type === 'peer_broadcast');
    expect(broadcastEvents).toHaveLength(2);
    const bytes = broadcastEvents.map((e) => e.peerPayloadBytes!).sort((a, b) => a - b);
    expect(bytes[0]).toBeLessThan(120);
    expect(bytes[1]).toBeGreaterThan(7000);

    // Legacy v8 commands remain 100% functional
    legacyConn.send({ kind: 'command', payload: { type: 'toggle-play' } });
    expect(hostCommands).toEqual([{ type: 'toggle-play' }]);

    legacyPeer.destroy();
    v2Client.destroy();
    host.destroy();
  });

  it('throttles liveTranscript ticks at 250ms without sending full script content', async () => {
    vi.useFakeTimers();
    const longState = makeLongScriptState();
    const receivedStates: RemoteSyncState[] = [];

    const host = new RemoteHostSession(
      {
        onStatusChange: () => {},
        onCommand: () => {},
        getLatestState: () => longState,
      },
      'THRT25'
    );
    await flushMicrotasks();

    const client = new RemoteClientSession(
      'THRT25',
      {
        onStatusChange: () => {},
        onState: (s) => receivedStates.push(s),
      },
      { role: 'remote' }
    );
    await flushMicrotasks();
    clearTelemetry();

    // Rapid burst of 4 transcript updates within 50ms
    host.broadcastTranscriptTick('哈囉', 'listening');
    vi.advanceTimersByTime(30);
    host.broadcastTranscriptTick('哈囉大家', 'listening');
    vi.advanceTimersByTime(30);
    host.broadcastTranscriptTick('哈囉大家好歡迎回到現場', 'listening');

    // Only leading update sent immediately
    const beforeFlush = getTelemetryEvents().filter((e) => e.type === 'peer_broadcast');
    expect(beforeFlush).toHaveLength(1);
    expect(beforeFlush[0].peerPayloadBytes!).toBeLessThan(200);

    // After 250ms throttle window, trailing latest transcript flushes cleanly
    vi.advanceTimersByTime(TRANSCRIPT_THROTTLE_MS);
    const afterFlush = getTelemetryEvents().filter((e) => e.type === 'peer_broadcast');
    expect(afterFlush).toHaveLength(2);
    expect(afterFlush[1].peerPayloadBytes!).toBeLessThan(250);
    expect(receivedStates[receivedStates.length - 1].liveTranscript).toBe(
      '哈囉大家好歡迎回到現場'
    );
    expect(receivedStates[receivedStates.length - 1].content).toBe(longState.content);

    client.destroy();
    host.destroy();
  });

  it('coalesces and throttles legacy v8 full-state fallbacks at 250ms while keeping v2 cursor-ticks immediate (<120B)', async () => {
    vi.useFakeTimers();
    let currentState = makeLongScriptState({ cursor: 10, liveTranscript: '' });

    const host = new RemoteHostSession(
      {
        onStatusChange: () => {},
        onCommand: () => {},
        getLatestState: () => currentState,
      },
      'MIX250'
    );
    await flushMicrotasks();

    // Modern v2 client
    const v2States: RemoteSyncState[] = [];
    const v2Client = new RemoteClientSession(
      'MIX250',
      {
        onStatusChange: () => {},
        onState: (s) => v2States.push(s),
      },
      { role: 'mirror' }
    );
    await flushMicrotasks();

    // Legacy v8 client (no hello)
    const legacyPeer = new FakePeer('legacy-v8-throttle');
    await flushMicrotasks();
    const legacyConn = legacyPeer.connect(roomCodeToPeerId('MIX250'));
    const legacyReceived: RemoteMessage[] = [];
    legacyConn.on('data', (raw) => {
      legacyReceived.push(raw as RemoteMessage);
    });
    await flushMicrotasks();

    // Clear initial connect snapshot
    legacyReceived.length = 0;
    v2States.length = 0;
    clearTelemetry();

    // Burst #1 at t = 0: both cursor-tick and transcript-tick fire together
    currentState = { ...currentState, cursor: 100, liveTranscript: '第一句測試' };
    host.broadcastCursorTick({
      cursor: 100,
      ratio: 0.1,
      sec: 10,
      aligned: true,
      running: true,
      mode: 'voice',
    });
    host.broadcastTranscriptTick('第一句測試', 'listening');

    // Legacy v8 peer receives ONLY 1 full state (no duplicate from transcript-tick within <250ms)
    expect(legacyReceived).toHaveLength(1);
    expect(legacyReceived[0].kind).toBe('state');

    // Burst #2 at t = 60ms (< 250ms): cursor and transcript advance again
    vi.advanceTimersByTime(60);
    currentState = { ...currentState, cursor: 135, liveTranscript: '第二句最新狀態' };
    host.broadcastCursorTick({
      cursor: 135,
      ratio: 0.15,
      sec: 12,
      aligned: true,
      running: true,
      mode: 'voice',
    });
    host.broadcastTranscriptTick('第二句最新狀態', 'listening');

    // v2 peer IMMEDIATELY gets both <120B cursor-ticks (100 & 135) plus the leading transcript-tick
    expect(v2States[v2States.length - 1].cursor).toBe(135);
    const v2SmallTicks = getTelemetryEvents().filter(
      (e) => e.type === 'peer_broadcast' && (e.peerPayloadBytes ?? Infinity) < 120
    );
    expect(v2SmallTicks).toHaveLength(3);
    expect(v2SmallTicks.map((e) => e.cursor)).toEqual([100, 100, 135]);

    // Legacy v8 peer STILL has only 1 full state during the 250ms throttle window
    expect(legacyReceived).toHaveLength(1);

    // After 250ms throttle window elapses, trailing flush delivers latest cursor + transcript to v8 once
    vi.advanceTimersByTime(LEGACY_STATE_THROTTLE_MS);
    expect(legacyReceived).toHaveLength(2);
    const trailingMsg = legacyReceived[1];
    expect(trailingMsg.kind).toBe('state');
    if (trailingMsg.kind === 'state') {
      expect(trailingMsg.payload.cursor).toBe(135);
      expect(trailingMsg.payload.liveTranscript).toBe('第二句最新狀態');
    }

    // Explicit full broadcastState (e.g. settings change) bypasses throttle and delivers immediately
    currentState = { ...currentState, fontSize: 64 };
    host.broadcastState(currentState);
    expect(legacyReceived).toHaveLength(3);
    if (legacyReceived[2].kind === 'state') {
      expect(legacyReceived[2].payload.fontSize).toBe(64);
    }

    legacyPeer.destroy();
    v2Client.destroy();
    host.destroy();
  });

  it('synchronizes followPreset & trackingState across v2 clients while keeping legacy v8 automatic downgrade intact', async () => {
    let currentState = makeLongScriptState({
      followPreset: 'standard',
      trackingState: 'tracking',
    });
    const hostCommands: unknown[] = [];

    const host = new RemoteHostSession(
      {
        onStatusChange: () => {},
        onCommand: (cmd) => hostCommands.push(cmd),
        getLatestState: () => currentState,
      },
      'M2SYNC'
    );
    await flushMicrotasks();

    const mirrorStates: RemoteSyncState[] = [];
    const mirrorClient = new RemoteClientSession(
      'M2SYNC',
      {
        onStatusChange: () => {},
        onState: (s) => mirrorStates.push(s),
      },
      { role: 'mirror' }
    );
    await flushMicrotasks();

    // Legacy v8 peer (no hello)
    const legacyPeer = new FakePeer('legacy-v8-m2');
    await flushMicrotasks();
    const legacyConn = legacyPeer.connect(roomCodeToPeerId('M2SYNC'));
    const legacyMessages: RemoteMessage[] = [];
    legacyConn.on('data', (raw) => legacyMessages.push(raw as RemoteMessage));
    await flushMicrotasks();

    expect(mirrorStates[0].followPreset).toBe('standard');
    expect(mirrorStates[0].trackingState).toBe('tracking');

    clearTelemetry();
    legacyMessages.length = 0;

    // 1. Remote controller updates followPreset via existing update-settings command
    expect(
      mirrorClient.sendCommand({
        type: 'update-settings',
        patch: { followPreset: 'gentle', scrollLeadLines: 1.25 },
      })
    ).toBe(true);
    expect(hostCommands).toEqual([
      {
        type: 'update-settings',
        patch: { followPreset: 'gentle', scrollLeadLines: 1.25 },
      },
    ]);

    currentState = {
      ...currentState,
      followPreset: 'gentle',
      scrollLeadLines: 1.25,
    };
    host.broadcastState(currentState);
    expect(mirrorStates[mirrorStates.length - 1].followPreset).toBe('gentle');
    expect(mirrorStates[mirrorStates.length - 1].scrollLeadLines).toBe(1.25);
    expect(legacyMessages).toHaveLength(1);
    expect(legacyMessages[0].kind).toBe('state');

    // 2. Host transitions trackingState (tracking -> waiting -> catching -> reconnecting) via <120B cursor-tick
    clearTelemetry();
    for (const nextTracking of ['waiting', 'catching', 'reconnecting'] as const) {
      currentState = { ...currentState, trackingState: nextTracking };
      host.broadcastCursorTick({
        cursor: 260,
        ratio: 0.4321,
        sec: 88,
        aligned: nextTracking !== 'waiting',
        running: true,
        mode: 'voice',
        trackingState: nextTracking,
      });
      expect(mirrorStates[mirrorStates.length - 1].trackingState).toBe(nextTracking);
    }

    const v2DeltaEvents = getTelemetryEvents().filter(
      (e) => e.type === 'peer_broadcast' && (e.peerPayloadBytes ?? Infinity) < 120
    );
    expect(v2DeltaEvents).toHaveLength(3);
    for (const evt of v2DeltaEvents) {
      expect(evt.peerPayloadBytes!).toBeLessThan(120);
    }

    legacyPeer.destroy();
    mirrorClient.destroy();
    host.destroy();
  });
});
