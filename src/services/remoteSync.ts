import Peer, { type DataConnection } from 'peerjs';
import type {
  RemoteCommand,
  RemoteConnectionStatus,
  RemoteMessage,
  RemoteSyncState,
} from '../types/remote';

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
        this.sendTo(conn, {
          kind: 'state',
          payload: this.callbacks.getLatestState(),
        });
      });

      conn.on('data', (raw) => {
        if (this.destroyed) return;
        const msg = raw as RemoteMessage | undefined;
        if (msg && msg.kind === 'command' && msg.payload) {
          if (msg.payload.type === 'request-state') {
            this.sendTo(conn, {
              kind: 'state',
              payload: this.callbacks.getLatestState(),
            });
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
 * Connects to a Prompter Host via its 6-character room code.
 */
export class RemoteClientSession {
  readonly roomCode: string;
  private peer: Peer | null = null;
  private conn: DataConnection | null = null;
  private callbacks: RemoteClientCallbacks;
  private destroyed = false;

  constructor(roomCode: string, callbacks: RemoteClientCallbacks) {
    this.roomCode = normalizeRoomCode(roomCode);
    this.callbacks = callbacks;
    this.connect();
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
        this.callbacks.onStatusChange('error', '提詞機已斷線或關閉遙控，請點「重新連線」。');
      });

      conn.on('error', () => {
        if (this.destroyed) return;
        this.callbacks.onStatusChange('error', '連線中斷，請確認提詞機畫面保持開啟後重試。');
      });
    });

    peer.on('error', (err) => {
      if (this.destroyed) return;
      const errType = (err as { type?: string })?.type ?? 'unknown';
      const friendly =
        errType === 'peer-unavailable'
          ? `找不到配對碼 ${this.roomCode}，請確認 iPad 端已開啟「手機遙控」。`
          : errType === 'network' || errType === 'server-error'
          ? '網路連線異常，請確認手機網路後重試。'
          : `無法連線至提詞機 (${errType})`;
      this.callbacks.onStatusChange('error', friendly);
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
}
