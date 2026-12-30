import Peer, { type DataConnection } from 'peerjs';
import type {
  RemoteCommand,
  RemoteConnectionStatus,
  RemoteMessage,
  RemoteSyncState,
} from '../types/remote';
import {
  isTelemetryEnabled,
  measurePayloadBytes,
  recordTelemetry,
} from '../utils/telemetry';

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PEER_PREFIX = 'flowprompt-rm-';

const ICE_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

export function generateRoomCode(length = 6): string {
  let code = '';
  const buf = new Uint32Array(length);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < length; i++) {
      code += ROOM_ALPHABET[buf[i] % ROOM_ALPHABET.length];
    }
  } else {
    for (let i = 0; i < length; i++) {
      code += ROOM_ALPHABET[Math.floor(Math.random() * ROOM_ALPHABET.length)];
    }
  }
  return code;
}

export function normalizeRoomCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

export function roomCodeToPeerId(code: string): string {
  return `${PEER_PREFIX}${normalizeRoomCode(code).toLowerCase()}`;
}

export function buildRemoteUrl(roomCode: string): string {
  if (typeof window === 'undefined') return `?remote=${roomCode}`;
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('remote', normalizeRoomCode(roomCode));
  return url.toString();
}

export function buildMirrorDisplayUrl(roomCode: string): string {
  if (typeof window === 'undefined') return `?display=${roomCode}`;
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('display', normalizeRoomCode(roomCode));
  return url.toString();
}

export function buildP2PTransferUrl(code: string): string {
  if (typeof window === 'undefined') return `?receive=${code}`;
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('receive', normalizeRoomCode(code));
  return url.toString();
}

function transferCodeToPeerId(code: string): string {
  return `flowprompt-tx-${normalizeRoomCode(code).toLowerCase()}`;
}

export interface RemoteHostCallbacks {
  onStatusChange: (
    status: RemoteConnectionStatus,
    connectedCount: number,
    message?: string
  ) => void;
  onCommand: (cmd: RemoteCommand) => void;
  getLatestState: () => RemoteSyncState;
}

/**
 * Runs on the Prompter device (e.g., iPad / Laptop).
 * Accepts WebRTC DataChannel connections from one or more phone remotes.
 */
export class RemoteHostSession {
  readonly roomCode: string;
  private peer: Peer | null = null;
  private connections = new Set<DataConnection>();
  private callbacks: RemoteHostCallbacks;
  private destroyed = false;

  constructor(callbacks: RemoteHostCallbacks, roomCode = generateRoomCode()) {
    this.roomCode = normalizeRoomCode(roomCode);
    this.callbacks = callbacks;
    this.initPeer();
  }

  private initPeer(): void {
    if (this.destroyed) return;
    this.callbacks.onStatusChange('connecting', 0, '正在建立遠端配對通道…');

    const peer = new Peer(roomCodeToPeerId(this.roomCode), {
      config: ICE_CONFIG,
      debug: 0,
    });
    this.peer = peer;

    peer.on('open', () => {
      if (this.destroyed) return;
      this.emitStatus();
    });

    peer.on('connection', (conn) => {
      if (this.destroyed) {
        conn.close();
        return;
      }

      conn.on('open', () => {
        if (this.destroyed) {
          conn.close();
          return;
        }
        this.connections.add(conn);
        this.emitStatus();
        // Immediately push full current state to newly connected remote
        const initialState = this.callbacks.getLatestState();
        const initialMsg: RemoteMessage = { kind: 'state', payload: initialState };
        this.sendTo(conn, initialMsg);
        if (isTelemetryEnabled()) {
          recordTelemetry({
            type: 'peer_broadcast',
            role: 'host',
            cursor: initialState.cursor,
            mode: initialState.mode,
            peerPayloadBytes: measurePayloadBytes(initialMsg),
            peerCount: 1,
          });
        }
      });

      conn.on('data', (raw) => {
        if (this.destroyed) return;
        const msg = raw as RemoteMessage | undefined;
        if (msg && msg.kind === 'command' && msg.payload) {
          if (msg.payload.type === 'request-state') {
            const latestState = this.callbacks.getLatestState();
            const stateMsg: RemoteMessage = { kind: 'state', payload: latestState };
            this.sendTo(conn, stateMsg);
            if (isTelemetryEnabled()) {
              recordTelemetry({
                type: 'peer_broadcast',
                role: 'host',
                cursor: latestState.cursor,
                mode: latestState.mode,
                peerPayloadBytes: measurePayloadBytes(stateMsg),
                peerCount: 1,
              });
            }
          } else {
            this.callbacks.onCommand(msg.payload);
          }
        }
      });

      conn.on('close', () => {
        this.connections.delete(conn);
        this.emitStatus();
      });

      conn.on('error', () => {
        this.connections.delete(conn);
        this.emitStatus();
      });
    });

    peer.on('disconnected', () => {
      if (this.destroyed) return;
      // Attempt automatic signaling reconnection
      try {
        peer.reconnect();
      } catch {
        this.callbacks.onStatusChange('error', this.connections.size, '配對伺服器暫時斷線');
      }
    });

    peer.on('error', (err) => {
      if (this.destroyed) return;
      const errType = (err as { type?: string })?.type ?? 'unknown';
      const friendly =
        errType === 'network' || errType === 'server-error'
          ? '無法連線至配對伺服器，請確認網路連線。'
          : errType === 'unavailable-id'
          ? '配對碼衝突，請重新開啟遙控配對。'
          : `遠端通道發生錯誤 (${errType})`;
      this.callbacks.onStatusChange('error', this.connections.size, friendly);
    });
  }

  private emitStatus(): void {
    const count = this.connections.size;
    if (count > 0) {
      this.callbacks.onStatusChange('connected', count, `已連線 ${count} 台遙控裝置`);
    } else {
      this.callbacks.onStatusChange('ready', 0, '等待手機掃描 QR Code 連線…');
    }
  }

  private sendTo(conn: DataConnection, message: RemoteMessage): void {
    if (!conn.open) return;
    try {
      conn.send(message);
    } catch {
      // Ignore transient send errors
    }
  }

  broadcastState(state: RemoteSyncState): void {
    if (this.destroyed || this.connections.size === 0) return;
    const msg: RemoteMessage = { kind: 'state', payload: state };
    for (const conn of this.connections) {
      this.sendTo(conn, msg);
    }
    if (isTelemetryEnabled()) {
      recordTelemetry({
        type: 'peer_broadcast',
        role: 'host',
        cursor: state.cursor,
        mode: state.mode,
        peerPayloadBytes: measurePayloadBytes(msg),
        peerCount: this.connections.size,
      });
    }
  }

  destroy(): void {
    this.destroyed = true;
    for (const conn of this.connections) {
      try {
        conn.close();
      } catch {
        // Ignore
      }
    }
    this.connections.clear();
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // Ignore
      }
      this.peer = null;
    }
  }
}

export interface RemoteClientCallbacks {
  onStatusChange: (status: RemoteConnectionStatus, message?: string) => void;
  onState: (state: RemoteSyncState) => void;
}

/**
 * Runs on the Phone / Director Remote device.
 * Connects to a Prompter Host via its 6-character room code,
 * with automatic exponential-backoff reconnection and tab-resume recovery.
 */
export class RemoteClientSession {
  readonly roomCode: string;
  private peer: Peer | null = null;
  private conn: DataConnection | null = null;
  private callbacks: RemoteClientCallbacks;
  private destroyed = false;
  private retryTimer: number | null = null;
  private retryCount = 0;
  private isConnected = false;
  private onVisChangeBound: () => void;

  constructor(roomCode: string, callbacks: RemoteClientCallbacks) {
    this.roomCode = normalizeRoomCode(roomCode);
    this.callbacks = callbacks;
    this.onVisChangeBound = () => {
      if (document.visibilityState === 'visible' && !this.destroyed && !this.isConnected) {
        this.retryCount = 0;
        this.reconnectNow();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisChangeBound);
    }
    this.connect();
  }

  reconnectNow(): void {
    if (this.destroyed) return;
    this.clearRetryTimer();
    this.teardownPeer();
    this.connect();
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleReconnect(reason: string): void {
    if (this.destroyed) return;
    this.isConnected = false;
    this.clearRetryTimer();
    const delayMs = Math.min(8000, 1500 * Math.pow(1.5, this.retryCount));
    this.retryCount += 1;
    this.callbacks.onStatusChange(
      'connecting',
      `${reason}（${Math.round(delayMs / 1000)} 秒後自動重連…）`
    );
    this.retryTimer = window.setTimeout(() => {
      if (!this.destroyed) {
        this.teardownPeer();
        this.connect();
      }
    }, delayMs);
  }

  private teardownPeer(): void {
    if (this.conn) {
      try {
        this.conn.close();
      } catch {
        // Ignore
      }
      this.conn = null;
    }
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // Ignore
      }
      this.peer = null;
    }
  }

  private connect(): void {
    if (this.destroyed) return;
    this.callbacks.onStatusChange('connecting', `正在連線至提詞機 (${this.roomCode})…`);

    const peer = new Peer({
      config: ICE_CONFIG,
      debug: 0,
    });
    this.peer = peer;

    peer.on('open', () => {
      if (this.destroyed) return;
      const conn = peer.connect(roomCodeToPeerId(this.roomCode), {
        reliable: true,
      });
      this.conn = conn;

      conn.on('open', () => {
        if (this.destroyed) return;
        this.isConnected = true;
        this.retryCount = 0;
        this.clearRetryTimer();
        this.callbacks.onStatusChange('connected', '已連線至提詞機');
        this.sendCommand({ type: 'request-state' });
      });

      conn.on('data', (raw) => {
        if (this.destroyed) return;
        const msg = raw as RemoteMessage | undefined;
        if (msg && msg.kind === 'state' && msg.payload) {
          this.callbacks.onState(msg.payload);
        }
      });

      conn.on('close', () => {
        if (this.destroyed) return;
        this.scheduleReconnect('連線中斷');
      });

      conn.on('error', () => {
        if (this.destroyed) return;
        this.scheduleReconnect('通道異常');
      });
    });

    peer.on('disconnected', () => {
      if (this.destroyed) return;
      if (!this.isConnected) {
        this.scheduleReconnect('信令伺服器斷線');
      }
    });

    peer.on('error', (err) => {
      if (this.destroyed) return;
      const errType = (err as { type?: string })?.type ?? 'unknown';
      if (errType === 'peer-unavailable') {
        this.scheduleReconnect(`等待提詞機 ${this.roomCode} 上線`);
      } else {
        this.scheduleReconnect('網路暫時中斷');
      }
    });
  }

  sendCommand(cmd: RemoteCommand): boolean {
    if (this.destroyed || !this.conn || !this.conn.open) return false;
    try {
      const msg: RemoteMessage = { kind: 'command', payload: cmd };
      this.conn.send(msg);
      return true;
    } catch {
      return false;
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.isConnected = false;
    this.clearRetryTimer();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisChangeBound);
    }
    this.teardownPeer();
  }
}

export interface P2PScriptPayload {
  title: string;
  content: string;
}

/**
 * Lightweight WebRTC one-way sender for transferring arbitrarily long scripts
 * via a tiny scannable QR code (?receive=CODE), bypassing URL length limits.
 */
export class ScriptTransferSender {
  readonly code: string;
  private peer: Peer | null = null;
  private destroyed = false;

  constructor(
    payload: P2PScriptPayload,
    onStatus: (status: 'ready' | 'sent' | 'error', message: string) => void
  ) {
    this.code = generateRoomCode();
    const peer = new Peer(transferCodeToPeerId(this.code), {
      config: ICE_CONFIG,
      debug: 0,
    });
    this.peer = peer;

    peer.on('open', () => {
      if (!this.destroyed) {
        onStatus('ready', '等待 iPad 掃描接收（支援任意長度長稿）…');
      }
    });

    peer.on('connection', (conn) => {
      conn.on('open', () => {
        if (this.destroyed) return;
        conn.send({ kind: 'script-transfer', payload });
        onStatus('sent', '已透過 P2P 成功傳送完整講稿到 iPad！');
      });
    });

    peer.on('error', () => {
      if (!this.destroyed) {
        onStatus('error', 'P2P 直傳通道建立失敗，建議改用下方「複製講稿連結」。');
      }
    });
  }

  destroy(): void {
    this.destroyed = true;
    try {
      this.peer?.destroy();
    } catch {
      // Ignore
    }
    this.peer = null;
  }
}

/**
 * Receives a script sent by ScriptTransferSender via `?receive=CODE`.
 */
export function receiveScriptViaP2P(
  code: string,
  timeoutMs = 15000
): Promise<P2PScriptPayload | null> {
  return new Promise((resolve) => {
    let settled = false;
    const peer = new Peer({ config: ICE_CONFIG, debug: 0 });

    const finish = (result: P2PScriptPayload | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      try {
        peer.destroy();
      } catch {
        // Ignore
      }
      resolve(result);
    };

    const timer = window.setTimeout(() => finish(null), timeoutMs);

    peer.on('open', () => {
      const conn = peer.connect(transferCodeToPeerId(code), { reliable: true });
      conn.on('data', (raw) => {
        const msg = raw as { kind?: string; payload?: P2PScriptPayload } | undefined;
        if (msg?.kind === 'script-transfer' && msg.payload && typeof msg.payload.content === 'string') {
          finish({
            title: msg.payload.title || '匯入的講稿',
            content: msg.payload.content,
          });
        }
      });
      conn.on('error', () => finish(null));
    });

    peer.on('error', () => finish(null));
  });
}
