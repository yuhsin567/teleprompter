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
  MAX_SCRIPT_CONTENT_LENGTH,
  MAX_SCRIPT_TITLE_LENGTH,
  MAX_TRANSCRIPT_LENGTH,
  RemoteClientSession,
  RemoteHostSession,
  TRANSCRIPT_THROTTLE_MS,
  buildCursorTickMessage,
  roomCodeToPeerId,
  sanitizeCursorTickPatch,
  sanitizeRemoteCommand,
  sanitizeRemoteSettingsPatch,
  sanitizeRemoteSyncState,
  sanitizeTranscriptTickPatch,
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

  it('M-01: blocks sensitive/disallowed keys, rejects invalid enums, clamps numeric bounds, and guards update-script on Host', async () => {
    // 1. Sensitive & prototype-pollution keys strictly blocked
    const maliciousPatch = JSON.parse(
      '{"deepgramApiKey":"dg-evil-key","speechEngine":"deepgram","selectedMicId":"mic-99","micNoiseGate":0.9,"language":"en-US","__proto__":{"polluted":true},"constructor":{},"prototype":{},"unknownKey":123}'
    );
    expect(sanitizeRemoteSettingsPatch(maliciousPatch)).toBeNull();

    // 2. Mixed malicious + valid patch keeps ONLY sanitized allowed keys
    const mixed = sanitizeRemoteSettingsPatch({
      deepgramApiKey: 'dg-secret-overwrite',
      speechEngine: 'deepgram',
      selectedMicId: 'bad-mic',
      micNoiseGate: 0.4,
      theme: 'invalid-theme',
      sensitivity: 'bogus',
      followPreset: 'turbo',
      mirrorHorizontal: 'true',
      fontSize: 9999,
      lineHeight: 0.5,
      contentWidth: 10,
      guideLinePosition: 99,
      scrollLeadLines: 12,
      autoScrollSpeed: 999,
      wordsPerMinute: 10,
      countdownSeconds: 99,
      mirrorVertical: true,
    });
    expect(mixed).toEqual({
      fontSize: 160,
      lineHeight: 1.3,
      contentWidth: 45,
      guideLinePosition: 50,
      scrollLeadLines: 2.5,
      autoScrollSpeed: 220,
      wordsPerMinute: 120,
      countdownSeconds: 5,
      mirrorVertical: true,
    });

    // 3. NaN / Infinity / invalid commands rejected or safely clamped
    expect(sanitizeRemoteCommand({ type: 'set-mode', mode: 'hacked' })).toBeNull();
    expect(sanitizeRemoteCommand({ type: 'jump-token', tokenIndex: NaN })).toBeNull();
    expect(sanitizeRemoteCommand({ type: 'jump-token', tokenIndex: Infinity })).toBeNull();
    expect(sanitizeRemoteCommand({ type: 'jump-token', tokenIndex: -5 })).toEqual({
      type: 'jump-token',
      tokenIndex: 0,
    });
    expect(sanitizeRemoteCommand({ type: 'nudge-cursor', delta: NaN })).toBeNull();
    expect(sanitizeRemoteCommand({ type: 'nudge-cursor', delta: 999999 })).toEqual({
      type: 'nudge-cursor',
      delta: 10_000,
    });
    expect(
      sanitizeRemoteCommand({ type: 'update-settings', patch: { theme: 'nope' } })
    ).toBeNull();

    // 4. update-script type & length guard (allows valid max length, rejects oversized/non-string)
    expect(sanitizeRemoteCommand({ type: 'update-script', content: 12345 })).toBeNull();
    expect(
      sanitizeRemoteCommand({
        type: 'update-script',
        title: 'ok',
        content: 'a'.repeat(MAX_SCRIPT_CONTENT_LENGTH + 1),
      })
    ).toBeNull();
    expect(
      sanitizeRemoteCommand({
        type: 'update-script',
        title: 't'.repeat(MAX_SCRIPT_TITLE_LENGTH + 1),
        content: 'valid',
      })
    ).toBeNull();
    expect(
      sanitizeRemoteCommand({
        type: 'update-script',
        title: 't'.repeat(MAX_SCRIPT_TITLE_LENGTH),
        content: 'a'.repeat(MAX_SCRIPT_CONTENT_LENGTH),
      })
    ).not.toBeNull();

    // 5. End-to-end RemoteHostSession drops malicious commands before invoking onCommand
    const receivedCommands: unknown[] = [];
    const host = new RemoteHostSession(
      {
        onStatusChange: () => {},
        onCommand: (cmd) => receivedCommands.push(cmd),
        getLatestState: () => makeLongScriptState(),
      },
      'SEC001'
    );
    await flushMicrotasks();

    const attackerPeer = new FakePeer('attacker-peer');
    await flushMicrotasks();
    const attackerConn = attackerPeer.connect(roomCodeToPeerId('SEC001'));
    await flushMicrotasks();

    attackerConn.send({
      kind: 'command',
      payload: {
        type: 'update-settings',
        patch: { deepgramApiKey: 'stolen', theme: 'crash-me', fontSize: 1e9 },
      },
    } as unknown as RemoteMessage);
    attackerConn.send({
      kind: 'command',
      payload: {
        type: 'update-settings',
        patch: { deepgramApiKey: 'only-secret', micNoiseGate: 0.4 },
      },
    } as unknown as RemoteMessage);
    attackerConn.send({
      kind: 'command',
      payload: { type: 'update-script', content: 'x'.repeat(MAX_SCRIPT_CONTENT_LENGTH + 10) },
    } as unknown as RemoteMessage);
    attackerConn.send({
      kind: 'command',
      payload: { type: 'set-mode', mode: 'invalid-mode' },
    } as unknown as RemoteMessage);

    // Only the clamped safe `fontSize` field should survive from command #1
    expect(receivedCommands).toEqual([
      { type: 'update-settings', patch: { fontSize: 160 } },
    ]);

    attackerPeer.destroy();
    host.destroy();
  });

  it('M-02: sanitizes malformed state, cursor-tick, and transcript-tick messages on RemoteClientSession without crashing', async () => {
    // 1. Direct helper checks
    expect(sanitizeRemoteSyncState(null)).toBeNull();
    expect(sanitizeRemoteSyncState({ content: 123 })).toBeNull();
    expect(
      sanitizeRemoteSyncState({ content: 'x'.repeat(MAX_SCRIPT_CONTENT_LENGTH + 1) })
    ).toBeNull();

    const dirtyState = sanitizeRemoteSyncState({
      title: 't'.repeat(MAX_SCRIPT_TITLE_LENGTH + 50),
      content: '測試講稿內容',
      cursor: -99,
      speakableCount: 1e9,
      mode: 'alien',
      isRunning: 'yes',
      speechStatus: 'exploded',
      fontSize: NaN,
      lineHeight: 99,
      autoScrollSpeed: -50,
      mirrorHorizontal: 'nope',
      mirrorVertical: true,
      contentWidth: 500,
      guideLinePosition: -10,
      theme: 'invalid-theme',
      showReadingGuide: 1,
      dimReadText: null,
      scrollLeadLines: 10,
      scrollRatio: 42,
      elapsedSec: Infinity,
      liveTranscript: 99999,
      followPreset: 'unknown',
      trackingState: 'unknown',
      isAligned: 'true',
    });
    expect(dirtyState).not.toBeNull();
    expect(dirtyState!.title.length).toBe(MAX_SCRIPT_TITLE_LENGTH);
    expect(dirtyState!.cursor).toBe(0);
    expect(dirtyState!.speakableCount).toBe(999999);
    expect(dirtyState!.mode).toBe('voice');
    expect(dirtyState!.isRunning).toBe(false);
    expect(dirtyState!.speechStatus).toBe('idle');
    expect(dirtyState!.fontSize).toBe(52);
    expect(dirtyState!.lineHeight).toBe(2.2);
    expect(dirtyState!.autoScrollSpeed).toBe(15);
    expect(dirtyState!.mirrorHorizontal).toBe(false);
    expect(dirtyState!.mirrorVertical).toBe(true);
    expect(dirtyState!.contentWidth).toBe(95);
    expect(dirtyState!.guideLinePosition).toBe(20);
    expect(dirtyState!.theme).toBe('obsidian');
    expect(dirtyState!.showReadingGuide).toBe(true);
    expect(dirtyState!.dimReadText).toBe(true);
    expect(dirtyState!.scrollLeadLines).toBe(2.5);
    expect(dirtyState!.scrollRatio).toBe(1);
    expect(dirtyState!.elapsedSec).toBe(0);
    expect(dirtyState!.liveTranscript).toBe('');
    expect(dirtyState!.followPreset).toBe('standard');
    expect(dirtyState!.trackingState).toBeUndefined();
    expect(dirtyState!.isAligned).toBeUndefined();

    expect(
      sanitizeCursorTickPatch({
        cursor: NaN,
        ratio: Infinity,
        sec: 'bad',
        aligned: 1,
        running: 'true',
        mode: 'bad',
        s: 99,
      })
    ).toBeNull();
    expect(
      sanitizeCursorTickPatch({
        cursor: 9999999,
        ratio: -0.5,
        sec: 120.4,
        aligned: true,
        running: false,
        mode: 'auto',
        s: 2,
      })
    ).toEqual({
      cursor: 999999,
      scrollRatio: 0,
      elapsedSec: 120,
      isAligned: true,
      isRunning: false,
      mode: 'auto',
      trackingState: 'catching',
    });

    expect(sanitizeTranscriptTickPatch({ liveTranscript: 12345 })).toBeNull();
    const longTranscript = sanitizeTranscriptTickPatch({
      liveTranscript: '字'.repeat(MAX_TRANSCRIPT_LENGTH + 40),
      speechStatus: 'bad-status',
    });
    expect(longTranscript).toEqual({
      liveTranscript: '字'.repeat(MAX_TRANSCRIPT_LENGTH),
    });

    // 2. End-to-end RemoteClientSession ignores malformed ticks and clamps finite out-of-range ticks
    const receivedStates: RemoteSyncState[] = [];
    const rogueHost = new FakePeer(roomCodeToPeerId('ROGUE1'));
    let hostConnRef: { emit: (event: string, ...args: unknown[]) => void; send: (d: RemoteMessage) => void } | null = null;
    rogueHost.on('connection', (conn) => {
      hostConnRef = conn as typeof hostConnRef;
    });
    await flushMicrotasks();

    const client = new RemoteClientSession('ROGUE1', {
      onStatusChange: () => {},
      onState: (s) => receivedStates.push(s),
    });
    await flushMicrotasks();

    // Send malformed initial state with invalid theme + non-string liveTranscript
    hostConnRef!.send({
      kind: 'state',
      payload: {
        ...makeLongScriptState({ cursor: 50, liveTranscript: '初始字幕' }),
        theme: 'boom',
        liveTranscript: { not: 'a string' },
      },
    } as unknown as RemoteMessage);
    expect(receivedStates).toHaveLength(1);
    expect(receivedStates[0].theme).toBe('obsidian');
    expect(receivedStates[0].liveTranscript).toBe('');

    // Non-string transcript-tick dropped completely
    hostConnRef!.send({
      kind: 'transcript-tick',
      liveTranscript: 42,
      speechStatus: 'listening',
    } as unknown as RemoteMessage);
    expect(receivedStates).toHaveLength(1);

    // Out-of-range cursor-tick safely clamped & invalid mode/NaN sec ignored
    hostConnRef!.send({
      kind: 'cursor-tick',
      cursor: 12345678,
      ratio: 7.5,
      sec: NaN,
      aligned: 'nope',
      running: true,
      mode: 'bogus',
      s: 1,
    } as unknown as RemoteMessage);
    expect(receivedStates).toHaveLength(2);
    expect(receivedStates[1].cursor).toBe(999999);
    expect(receivedStates[1].scrollRatio).toBe(1);
    expect(receivedStates[1].elapsedSec).toBe(0);
    expect(receivedStates[1].mode).toBe('voice');
    expect(receivedStates[1].isRunning).toBe(true);
    expect(receivedStates[1].trackingState).toBe('waiting');

    // Valid transcript-tick truncated cleanly to MAX_TRANSCRIPT_LENGTH
    hostConnRef!.send({
      kind: 'transcript-tick',
      liveTranscript: '話'.repeat(MAX_TRANSCRIPT_LENGTH + 20),
      speechStatus: 'listening',
    } as unknown as RemoteMessage);
    expect(receivedStates).toHaveLength(3);
    expect(receivedStates[2].liveTranscript.length).toBe(MAX_TRANSCRIPT_LENGTH);
    expect(receivedStates[2].speechStatus).toBe('listening');

    client.destroy();
    rogueHost.destroy();
  });
});
