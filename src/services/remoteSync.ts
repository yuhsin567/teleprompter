import Peer, { type DataConnection } from 'peerjs';
import type {
  RemoteClientRole,
  RemoteCommand,
  RemoteConnectionStatus,
  RemoteCursorTick,
  RemoteMessage,
  RemoteSyncState,
} from '../types/remote';
import type {
  AlignmentSensitivity,
  FollowPreset,
  PrompterMode,
  PrompterSettings,
  PrompterTheme,
  SpeechStatus,
  TrackingState,
} from '../types/teleprompter';
import {
  DEFAULT_FOLLOW_PRESET,
  isFollowPreset,
} from '../engine/followPresets';
import {
  decodeTrackingStateCode,
  encodeTrackingStateCode,
} from '../engine/trackingState';
import {
  isTelemetryEnabled,
  measurePayloadBytes,
  recordTelemetry,
} from '../utils/telemetry';

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PEER_PREFIX = 'flowprompt-rm-';
export const REMOTE_PROTOCOL_VERSION = 2;
export const TRANSCRIPT_THROTTLE_MS = 250;
export const LEGACY_STATE_THROTTLE_MS = 250;
const TRANSCRIPT_WIRE_MAX_CHARS = 48;

interface PeerCapabilities {
  protocolVersion: number;
  supportsDelta: boolean;
  role?: RemoteClientRole;
}

function roundScrollRatio(ratio: number): number {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  return Math.round(clamped * 10000) / 10000;
}

const MAX_WIRE_CURSOR = 999999;
const MAX_WIRE_SEC = 99999;
export const MAX_SCRIPT_TITLE_LENGTH = 500;
export const MAX_SCRIPT_CONTENT_LENGTH = 200_000;
export const MAX_TRANSCRIPT_LENGTH = 256;
export const MAX_CURSOR_DELTA = 10_000;

/**
 * Strict allowlist of host settings that remote controllers are permitted to update.
 * Sensitive / device-local keys (`deepgramApiKey`, `speechEngine`, `selectedMicId`,
 * `micNoiseGate`, `language`) are deliberately excluded.
 */
export const ALLOWED_REMOTE_SETTING_KEYS: ReadonlySet<keyof PrompterSettings> = new Set<
  keyof PrompterSettings
>([
  'fontSize',
  'lineHeight',
  'contentWidth',
  'guideLinePosition',
  'scrollLeadLines',
  'autoScrollSpeed',
  'mirrorHorizontal',
  'mirrorVertical',
  'theme',
  'sensitivity',
  'followPreset',
  'showReadingGuide',
  'dimReadText',
  'showLiveTranscript',
  'wordsPerMinute',
  'countdownSeconds',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPrompterMode(value: unknown): value is PrompterMode {
  return value === 'voice' || value === 'auto' || value === 'manual';
}

function isPrompterTheme(value: unknown): value is PrompterTheme {
  return (
    value === 'obsidian' ||
    value === 'pure-black' ||
    value === 'contrast-yellow'
  );
}

function isAlignmentSensitivity(value: unknown): value is AlignmentSensitivity {
  return value === 'strict' || value === 'balanced' || value === 'relaxed';
}

function isSpeechStatus(value: unknown): value is SpeechStatus {
  return (
    value === 'idle' ||
    value === 'listening' ||
    value === 'reconnecting' ||
    value === 'error' ||
    value === 'unsupported'
  );
}

function isTrackingState(value: unknown): value is TrackingState {
  return (
    value === 'tracking' ||
    value === 'waiting' ||
    value === 'catching' ||
    value === 'reconnecting'
  );
}

function clampFinite(
  value: unknown,
  min: number,
  max: number,
  decimals = 0
): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const clamped = Math.min(max, Math.max(min, value));
  if (decimals <= 0) return Math.round(clamped);
  const factor = 10 ** decimals;
  return Math.round(clamped * factor) / factor;
}

/**
 * Validate and sanitize an untrusted remote `update-settings` patch against
 * `ALLOWED_REMOTE_SETTING_KEYS`, enforcing strict types and numeric bounds.
 * Returns `null` if no valid allowlisted fields remain.
 */
export function sanitizeRemoteSettingsPatch(
  raw: unknown
): Partial<PrompterSettings> | null {
  if (!isPlainObject(raw)) return null;
  const out: Partial<PrompterSettings> = {};
  let accepted = 0;

  const setField = <K extends keyof PrompterSettings>(
    key: K,
    val: PrompterSettings[K] | undefined
  ) => {
    if (val !== undefined) {
      out[key] = val;
      accepted += 1;
    }
  };

  for (const key of ALLOWED_REMOTE_SETTING_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const val = raw[key];

    switch (key) {
      case 'fontSize':
        setField('fontSize', clampFinite(val, 28, 160, 0));
        break;
      case 'lineHeight':
        setField('lineHeight', clampFinite(val, 1.3, 2.2, 2));
        break;
      case 'contentWidth':
        setField('contentWidth', clampFinite(val, 45, 95, 0));
        break;
      case 'guideLinePosition':
        setField('guideLinePosition', clampFinite(val, 20, 50, 0));
        break;
      case 'scrollLeadLines':
        setField('scrollLeadLines', clampFinite(val, 0, 2.5, 2));
        break;
      case 'autoScrollSpeed':
        setField('autoScrollSpeed', clampFinite(val, 15, 220, 0));
        break;
      case 'wordsPerMinute':
        setField('wordsPerMinute', clampFinite(val, 120, 340, 0));
        break;
      case 'countdownSeconds':
        setField('countdownSeconds', clampFinite(val, 0, 5, 0));
        break;
      case 'mirrorHorizontal':
      case 'mirrorVertical':
      case 'showReadingGuide':
      case 'dimReadText':
      case 'showLiveTranscript':
        if (typeof val === 'boolean') {
          setField(key, val);
        }
        break;
      case 'theme':
        if (isPrompterTheme(val)) {
          setField('theme', val);
        }
        break;
      case 'sensitivity':
        if (isAlignmentSensitivity(val)) {
          setField('sensitivity', val);
        }
        break;
      case 'followPreset':
        if (isFollowPreset(val)) {
          setField('followPreset', val as FollowPreset);
        }
        break;
    }
  }

  return accepted > 0 ? out : null;
}

/**
 * Validate and sanitize an untrusted `RemoteCommand` received over WebRTC.
 * Returns `null` for malformed, disallowed, or oversized commands.
 */
export function sanitizeRemoteCommand(raw: unknown): RemoteCommand | null {
  if (!isPlainObject(raw) || typeof raw.type !== 'string') return null;

  switch (raw.type) {
    case 'toggle-play':
      return { type: 'toggle-play' };
    case 'reset':
      return { type: 'reset' };
    case 'request-state':
      return { type: 'request-state' };
    case 'set-mode':
      return isPrompterMode(raw.mode) ? { type: 'set-mode', mode: raw.mode } : null;
    case 'jump-token': {
      const tokenIndex = clampFinite(raw.tokenIndex, 0, MAX_WIRE_CURSOR, 0);
      return tokenIndex !== undefined ? { type: 'jump-token', tokenIndex } : null;
    }
    case 'nudge-cursor': {
      const delta = clampFinite(raw.delta, -MAX_CURSOR_DELTA, MAX_CURSOR_DELTA, 0);
      return delta !== undefined ? { type: 'nudge-cursor', delta } : null;
    }
    case 'update-settings': {
      const patch = sanitizeRemoteSettingsPatch(raw.patch);
      return patch ? { type: 'update-settings', patch } : null;
    }
    case 'update-script': {
      if (
        typeof raw.content !== 'string' ||
        raw.content.length > MAX_SCRIPT_CONTENT_LENGTH
      ) {
        return null;
      }
      if (raw.title !== undefined) {
        if (
          typeof raw.title !== 'string' ||
          raw.title.length > MAX_SCRIPT_TITLE_LENGTH
        ) {
          return null;
        }
        return { type: 'update-script', title: raw.title, content: raw.content };
      }
      return { type: 'update-script', content: raw.content };
    }
    default:
      return null;
  }
}

/**
 * Validate and sanitize an incoming full `RemoteSyncState` snapshot on the client.
 * Returns `null` if the payload is not a valid object or carries an invalid/oversized script.
 */
export function sanitizeRemoteSyncState(raw: unknown): RemoteSyncState | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.content !== 'string' ||
    raw.content.length > MAX_SCRIPT_CONTENT_LENGTH
  ) {
    return null;
  }

  const title =
    typeof raw.title === 'string'
      ? raw.title.slice(0, MAX_SCRIPT_TITLE_LENGTH)
      : '';
  const liveTranscript =
    typeof raw.liveTranscript === 'string'
      ? raw.liveTranscript.slice(-MAX_TRANSCRIPT_LENGTH)
      : '';

  const sanitized: RemoteSyncState = {
    title,
    content: raw.content,
    cursor: clampFinite(raw.cursor, 0, MAX_WIRE_CURSOR, 0) ?? 0,
    speakableCount: clampFinite(raw.speakableCount, 0, MAX_WIRE_CURSOR, 0) ?? 0,
    mode: isPrompterMode(raw.mode) ? raw.mode : 'voice',
    isRunning: typeof raw.isRunning === 'boolean' ? raw.isRunning : false,
    speechStatus: isSpeechStatus(raw.speechStatus) ? raw.speechStatus : 'idle',
    fontSize: clampFinite(raw.fontSize, 28, 160, 0) ?? 52,
    lineHeight: clampFinite(raw.lineHeight, 1.3, 2.2, 2) ?? 1.6,
    autoScrollSpeed: clampFinite(raw.autoScrollSpeed, 15, 220, 0) ?? 65,
    mirrorHorizontal:
      typeof raw.mirrorHorizontal === 'boolean' ? raw.mirrorHorizontal : false,
    mirrorVertical:
      typeof raw.mirrorVertical === 'boolean' ? raw.mirrorVertical : false,
    contentWidth: clampFinite(raw.contentWidth, 45, 95, 0) ?? 72,
    guideLinePosition: clampFinite(raw.guideLinePosition, 20, 50, 0) ?? 32,
    theme: isPrompterTheme(raw.theme) ? raw.theme : 'obsidian',
    showReadingGuide:
      typeof raw.showReadingGuide === 'boolean' ? raw.showReadingGuide : true,
    dimReadText: typeof raw.dimReadText === 'boolean' ? raw.dimReadText : true,
    scrollLeadLines: clampFinite(raw.scrollLeadLines, 0, 2.5, 2) ?? 1.0,
    scrollRatio:
      typeof raw.scrollRatio === 'number' && Number.isFinite(raw.scrollRatio)
        ? roundScrollRatio(raw.scrollRatio)
        : 0,
    elapsedSec: clampFinite(raw.elapsedSec, 0, MAX_WIRE_SEC, 0) ?? 0,
    liveTranscript,
    followPreset: isFollowPreset(raw.followPreset)
      ? raw.followPreset
      : DEFAULT_FOLLOW_PRESET,
  };

  if (typeof raw.isAligned === 'boolean') {
    sanitized.isAligned = raw.isAligned;
  }
  if (isTrackingState(raw.trackingState)) {
    sanitized.trackingState = raw.trackingState;
  }

  return sanitized;
}

/**
 * Validate and sanitize an incoming `cursor-tick` delta into a partial state patch.
 * Invalid fields are omitted so existing valid client state is preserved; returns `null`
 * if no valid field is present.
 */
export function sanitizeCursorTickPatch(
  raw: unknown
): Partial<RemoteSyncState> | null {
  if (!isPlainObject(raw)) return null;
  const patch: Partial<RemoteSyncState> = {};
  let accepted = 0;

  const cursor = clampFinite(raw.cursor, 0, MAX_WIRE_CURSOR, 0);
  if (cursor !== undefined) {
    patch.cursor = cursor;
    accepted += 1;
  }
  if (typeof raw.ratio === 'number' && Number.isFinite(raw.ratio)) {
    patch.scrollRatio = roundScrollRatio(raw.ratio);
    accepted += 1;
  }
  const sec = clampFinite(raw.sec, 0, MAX_WIRE_SEC, 0);
  if (sec !== undefined) {
    patch.elapsedSec = sec;
    accepted += 1;
  }
  if (typeof raw.aligned === 'boolean') {
    patch.isAligned = raw.aligned;
    accepted += 1;
  }
  if (typeof raw.running === 'boolean') {
    patch.isRunning = raw.running;
    accepted += 1;
  }
  if (isPrompterMode(raw.mode)) {
    patch.mode = raw.mode;
    accepted += 1;
  }
  const decodedTracking = decodeTrackingStateCode(
    raw.s as Parameters<typeof decodeTrackingStateCode>[0]
  );
  if (decodedTracking !== undefined) {
    patch.trackingState = decodedTracking;
    accepted += 1;
  }

  return accepted > 0 ? patch : null;
}

/**
 * Validate and sanitize an incoming `transcript-tick` delta.
 * Returns `null` if `liveTranscript` is not a string.
 */
export function sanitizeTranscriptTickPatch(
  raw: unknown
): Partial<Pick<RemoteSyncState, 'liveTranscript' | 'speechStatus'>> | null {
  if (!isPlainObject(raw) || typeof raw.liveTranscript !== 'string') {
    return null;
  }
  const patch: Partial<Pick<RemoteSyncState, 'liveTranscript' | 'speechStatus'>> = {
    liveTranscript: raw.liveTranscript.slice(-MAX_TRANSCRIPT_LENGTH),
  };
  if (isSpeechStatus(raw.speechStatus)) {
    patch.speechStatus = raw.speechStatus;
  }
  return patch;
}

export function buildCursorTickMessage(
  tick: RemoteCursorTick
): Extract<RemoteMessage, { kind: 'cursor-tick' }> {
  const safeCursor = Number.isFinite(tick.cursor)
    ? Math.min(MAX_WIRE_CURSOR, Math.max(0, Math.round(tick.cursor)))
    : 0;
  const safeSec = Number.isFinite(tick.sec)
    ? Math.min(MAX_WIRE_SEC, Math.max(0, Math.round(tick.sec)))
    : 0;
  const resolvedTracking =
    tick.trackingState ?? decodeTrackingStateCode(tick.s);
  const msg: Extract<RemoteMessage, { kind: 'cursor-tick' }> = {
    kind: 'cursor-tick',
    cursor: safeCursor,
    ratio: roundScrollRatio(tick.ratio),
    sec: safeSec,
    aligned: Boolean(tick.aligned),
    running: Boolean(tick.running),
    mode: tick.mode,
  };
  if (resolvedTracking !== undefined) {
    msg.s = encodeTrackingStateCode(resolvedTracking);
  }
  return msg;
}

export function buildTranscriptTickMessage(
  liveTranscript: string,
  speechStatus?: SpeechStatus
): Extract<RemoteMessage, { kind: 'transcript-tick' }> {
  const trimmed =
    liveTranscript.length > TRANSCRIPT_WIRE_MAX_CHARS
      ? liveTranscript.slice(-TRANSCRIPT_WIRE_MAX_CHARS)
      : liveTranscript;
  return speechStatus !== undefined
    ? { kind: 'transcript-tick', liveTranscript: trimmed, speechStatus }
    : { kind: 'transcript-tick', liveTranscript: trimmed };
}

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
 * Accepts WebRTC DataChannel connections from one or more phone remotes / mirror displays.
 * Negotiates protocol v2 lightweight delta ticks while automatically falling back to
 * legacy v8 full `state` snapshots for older uncached clients.
 */
export class RemoteHostSession {
  readonly roomCode: string;
  private peer: Peer | null = null;
  private peers = new Map<DataConnection, PeerCapabilities>();
  private callbacks: RemoteHostCallbacks;
  private destroyed = false;
  private lastTranscriptFlushTs = -Infinity;
  private transcriptThrottleTimer: number | null = null;
  private pendingTranscript: {
    liveTranscript: string;
    speechStatus?: SpeechStatus;
  } | null = null;
  private lastSentTranscriptKey = '';
  private lastLegacyFallbackFlushTs = -Infinity;
  private legacyFallbackTimer: number | null = null;
  private pendingLegacyStateGetter: (() => RemoteSyncState) | null = null;

  constructor(callbacks: RemoteHostCallbacks, roomCode = generateRoomCode()) {
    this.roomCode = normalizeRoomCode(roomCode);
    this.callbacks = callbacks;
    this.initPeer();
  }

  getPeerCapabilities(conn: DataConnection): Readonly<PeerCapabilities> | undefined {
    return this.peers.get(conn);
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
        // Default to v8 legacy mode until client declares v2 capability via `hello`
        this.peers.set(conn, { protocolVersion: 1, supportsDelta: false });
        this.emitStatus();
        // Immediately push full current state snapshot to newly connected peer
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
        if (!isPlainObject(raw) || typeof raw.kind !== 'string') return;

        if (raw.kind === 'hello') {
          const existing = this.peers.get(conn);
          if (existing) {
            existing.protocolVersion =
              typeof raw.protocolVersion === 'number' && Number.isFinite(raw.protocolVersion)
                ? raw.protocolVersion
                : REMOTE_PROTOCOL_VERSION;
            existing.supportsDelta = Boolean(raw.supportsDelta);
            if (raw.role === 'mirror' || raw.role === 'remote') {
              existing.role = raw.role;
            }
            this.pruneLegacyFallbackTimerIfUnused();
          }
          return;
        }

        if (raw.kind === 'command') {
          const safeCmd = sanitizeRemoteCommand(raw.payload);
          if (!safeCmd) return;
          if (safeCmd.type === 'request-state') {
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
            this.callbacks.onCommand(safeCmd);
          }
        }
      });

      conn.on('close', () => {
        this.peers.delete(conn);
        this.pruneLegacyFallbackTimerIfUnused();
        this.emitStatus();
      });

      conn.on('error', () => {
        this.peers.delete(conn);
        this.pruneLegacyFallbackTimerIfUnused();
        this.emitStatus();
      });
    });

    peer.on('disconnected', () => {
      if (this.destroyed) return;
      // Attempt automatic signaling reconnection
      try {
        peer.reconnect();
      } catch {
        this.callbacks.onStatusChange('error', this.peers.size, '配對伺服器暫時斷線');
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
      this.callbacks.onStatusChange('error', this.peers.size, friendly);
    });
  }

  private emitStatus(): void {
    const count = this.peers.size;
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

  private partitionPeers(): { deltaPeers: DataConnection[]; legacyPeers: DataConnection[] } {
    const deltaPeers: DataConnection[] = [];
    const legacyPeers: DataConnection[] = [];
    for (const [conn, caps] of this.peers) {
      if (caps.supportsDelta) {
        deltaPeers.push(conn);
      } else {
        legacyPeers.push(conn);
      }
    }
    return { deltaPeers, legacyPeers };
  }

  private clearLegacyFallbackTimer(): void {
    if (this.legacyFallbackTimer !== null) {
      window.clearTimeout(this.legacyFallbackTimer);
      this.legacyFallbackTimer = null;
    }
    this.pendingLegacyStateGetter = null;
  }

  private pruneLegacyFallbackTimerIfUnused(): void {
    if (this.legacyFallbackTimer === null && !this.pendingLegacyStateGetter) return;
    if (this.partitionPeers().legacyPeers.length === 0) {
      this.clearLegacyFallbackTimer();
    }
  }

  /**
   * Coalesce and throttle high-frequency delta fallbacks (`cursor-tick` + `transcript-tick`)
   * for legacy v8 peers to at most once per 250ms with a trailing flush so rapid combined
   * cursor+transcript updates never double full-state bandwidth while still guaranteeing
   * final-state delivery.
   */
  private scheduleLegacyFallback(getState?: () => RemoteSyncState): void {
    if (this.destroyed) return;
    const { legacyPeers } = this.partitionPeers();
    if (legacyPeers.length === 0) {
      this.clearLegacyFallbackTimer();
      return;
    }

    this.pendingLegacyStateGetter = getState ?? this.callbacks.getLatestState;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const elapsed = now - this.lastLegacyFallbackFlushTs;

    if (elapsed >= LEGACY_STATE_THROTTLE_MS) {
      this.flushLegacyFallback();
      return;
    }

    if (this.legacyFallbackTimer === null) {
      const waitMs = Math.max(10, LEGACY_STATE_THROTTLE_MS - elapsed);
      this.legacyFallbackTimer = window.setTimeout(() => {
        this.legacyFallbackTimer = null;
        this.flushLegacyFallback();
      }, waitMs);
    }
  }

  private flushLegacyFallback(): void {
    if (this.destroyed || !this.pendingLegacyStateGetter) {
      this.pendingLegacyStateGetter = null;
      return;
    }

    const getter = this.pendingLegacyStateGetter;
    this.pendingLegacyStateGetter = null;

    const { legacyPeers } = this.partitionPeers();
    if (legacyPeers.length === 0) return;

    this.lastLegacyFallbackFlushTs =
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    const fullState = getter();
    const stateMsg: RemoteMessage = { kind: 'state', payload: fullState };
    for (const conn of legacyPeers) {
      this.sendTo(conn, stateMsg);
    }
    if (isTelemetryEnabled()) {
      recordTelemetry({
        type: 'peer_broadcast',
        role: 'host',
        cursor: fullState.cursor,
        mode: fullState.mode,
        peerPayloadBytes: measurePayloadBytes(stateMsg),
        peerCount: legacyPeers.length,
      });
    }
  }

  /**
   * Push full `kind: 'state'` snapshot immediately to all connected peers (used for
   * script/settings edits and explicit full state sync requests).
   */
  broadcastState(state: RemoteSyncState): void {
    if (this.destroyed || this.peers.size === 0) return;
    this.clearLegacyFallbackTimer();
    this.lastLegacyFallbackFlushTs =
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    const msg: RemoteMessage = { kind: 'state', payload: state };
    for (const conn of this.peers.keys()) {
      this.sendTo(conn, msg);
    }
    if (isTelemetryEnabled()) {
      recordTelemetry({
        type: 'peer_broadcast',
        role: 'host',
        cursor: state.cursor,
        mode: state.mode,
        peerPayloadBytes: measurePayloadBytes(msg),
        peerCount: this.peers.size,
      });
    }
  }

  /**
   * Push lightweight `< 120 B` `cursor-tick` delta to protocol v2 peers while automatically
   * degrading to 250ms-throttled full `kind: 'state'` snapshots for legacy v8 peers.
   */
  broadcastCursorTick(
    tick: RemoteCursorTick,
    getLegacyState?: () => RemoteSyncState
  ): void {
    if (this.destroyed || this.peers.size === 0) return;
    const { deltaPeers, legacyPeers } = this.partitionPeers();

    if (deltaPeers.length > 0) {
      const tickMsg = buildCursorTickMessage(tick);
      for (const conn of deltaPeers) {
        this.sendTo(conn, tickMsg);
      }
      if (isTelemetryEnabled()) {
        recordTelemetry({
          type: 'peer_broadcast',
          role: 'host',
          cursor: tickMsg.cursor,
          mode: tickMsg.mode,
          peerPayloadBytes: measurePayloadBytes(tickMsg),
          peerCount: deltaPeers.length,
        });
      }
    }

    if (legacyPeers.length > 0) {
      this.scheduleLegacyFallback(getLegacyState);
    }
  }

  /**
   * Throttled (~250ms) lightweight live transcript / speech status broadcast without script content.
   * Automatically degrades to 250ms-coalesced full `kind: 'state'` for legacy v8 peers.
   */
  broadcastTranscriptTick(
    liveTranscript: string,
    speechStatus?: SpeechStatus
  ): void {
    if (this.destroyed || this.peers.size === 0) return;

    const key = `${speechStatus ?? ''}\u0000${liveTranscript}`;
    if (key === this.lastSentTranscriptKey && !this.pendingTranscript) {
      return;
    }

    this.pendingTranscript = { liveTranscript, speechStatus };

    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const elapsed = now - this.lastTranscriptFlushTs;

    if (elapsed >= TRANSCRIPT_THROTTLE_MS) {
      this.flushPendingTranscript();
      return;
    }

    if (this.transcriptThrottleTimer === null) {
      const waitMs = Math.max(10, TRANSCRIPT_THROTTLE_MS - elapsed);
      this.transcriptThrottleTimer = window.setTimeout(() => {
        this.transcriptThrottleTimer = null;
        this.flushPendingTranscript();
      }, waitMs);
    }
  }

  private flushPendingTranscript(): void {
    if (this.destroyed || !this.pendingTranscript || this.peers.size === 0) {
      this.pendingTranscript = null;
      return;
    }

    const { liveTranscript, speechStatus } = this.pendingTranscript;
    this.pendingTranscript = null;
    this.lastTranscriptFlushTs =
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.lastSentTranscriptKey = `${speechStatus ?? ''}\u0000${liveTranscript}`;

    const { deltaPeers, legacyPeers } = this.partitionPeers();

    if (deltaPeers.length > 0) {
      const msg = buildTranscriptTickMessage(liveTranscript, speechStatus);
      for (const conn of deltaPeers) {
        this.sendTo(conn, msg);
      }
      if (isTelemetryEnabled()) {
        const latest = this.callbacks.getLatestState();
        recordTelemetry({
          type: 'peer_broadcast',
          role: 'host',
          cursor: latest.cursor,
          mode: latest.mode,
          peerPayloadBytes: measurePayloadBytes(msg),
          peerCount: deltaPeers.length,
        });
      }
    }

    if (legacyPeers.length > 0) {
      this.scheduleLegacyFallback();
    }
  }

  destroy(): void {
    this.destroyed = true;
    if (this.transcriptThrottleTimer !== null) {
      window.clearTimeout(this.transcriptThrottleTimer);
      this.transcriptThrottleTimer = null;
    }
    this.pendingTranscript = null;
    this.clearLegacyFallbackTimer();
    for (const conn of this.peers.keys()) {
      try {
        conn.close();
      } catch {
        // Ignore
      }
    }
    this.peers.clear();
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

export interface RemoteClientOptions {
  role?: RemoteClientRole;
}

/**
 * Runs on the Phone / Director Remote or Secondary Mirror Display device.
 * Connects to a Prompter Host via its 6-character room code, negotiates protocol v2
 * lightweight delta updates (while remaining 100% compatible with legacy v8 hosts),
 * and merges incremental ticks seamlessly into local RemoteSyncState.
 */
export class RemoteClientSession {
  readonly roomCode: string;
  private peer: Peer | null = null;
  private conn: DataConnection | null = null;
  private callbacks: RemoteClientCallbacks;
  private role?: RemoteClientRole;
  private destroyed = false;
  private retryTimer: number | null = null;
  private initialStateFallbackTimer: number | null = null;
  private retryCount = 0;
  private isConnected = false;
  private latestState: RemoteSyncState | null = null;
  private onVisChangeBound: () => void;

  constructor(
    roomCode: string,
    callbacks: RemoteClientCallbacks,
    options?: RemoteClientOptions
  ) {
    this.roomCode = normalizeRoomCode(roomCode);
    this.callbacks = callbacks;
    this.role = options?.role;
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
    if (this.initialStateFallbackTimer !== null) {
      window.clearTimeout(this.initialStateFallbackTimer);
      this.initialStateFallbackTimer = null;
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
    if (this.initialStateFallbackTimer !== null) {
      window.clearTimeout(this.initialStateFallbackTimer);
      this.initialStateFallbackTimer = null;
    }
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

  private sendHello(): void {
    if (this.destroyed || !this.conn || !this.conn.open) return;
    try {
      const helloMsg: RemoteMessage = this.role
        ? {
            kind: 'hello',
            protocolVersion: REMOTE_PROTOCOL_VERSION,
            supportsDelta: true,
            role: this.role,
          }
        : {
            kind: 'hello',
            protocolVersion: REMOTE_PROTOCOL_VERSION,
            supportsDelta: true,
          };
      this.conn.send(helloMsg);
    } catch {
      // Ignore transient send errors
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
      this.latestState = null;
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
        // Announce v2 delta capability; Host pushes initial full state on open
        this.sendHello();
        // Fallback: if initial state push hasn't arrived yet, request a full snapshot once
        if (this.latestState === null) {
          this.initialStateFallbackTimer = window.setTimeout(() => {
            this.initialStateFallbackTimer = null;
            if (!this.destroyed && this.isConnected && this.latestState === null) {
              this.sendCommand({ type: 'request-state' });
            }
          }, 250);
        }
      });

      conn.on('data', (raw) => {
        if (this.destroyed) return;
        if (!isPlainObject(raw) || typeof raw.kind !== 'string') return;

        if (raw.kind === 'state') {
          const sanitized = sanitizeRemoteSyncState(raw.payload);
          if (!sanitized) return;
          if (this.initialStateFallbackTimer !== null) {
            window.clearTimeout(this.initialStateFallbackTimer);
            this.initialStateFallbackTimer = null;
          }
          this.latestState = sanitized;
          this.callbacks.onState(sanitized);
          return;
        }

        if (raw.kind === 'cursor-tick') {
          if (!this.latestState) {
            this.sendCommand({ type: 'request-state' });
            return;
          }
          const patch = sanitizeCursorTickPatch(raw);
          if (!patch) return;
          const merged: RemoteSyncState = {
            ...this.latestState,
            ...patch,
          };
          this.latestState = merged;
          this.callbacks.onState(merged);
          return;
        }

        if (raw.kind === 'transcript-tick') {
          if (!this.latestState) {
            this.sendCommand({ type: 'request-state' });
            return;
          }
          const patch = sanitizeTranscriptTickPatch(raw);
          if (!patch) return;
          const merged: RemoteSyncState = {
            ...this.latestState,
            ...patch,
          };
          this.latestState = merged;
          this.callbacks.onState(merged);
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
    this.latestState = null;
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
        if (
          msg?.kind === 'script-transfer' &&
          msg.payload &&
          typeof msg.payload.content === 'string' &&
          msg.payload.content.length <= MAX_SCRIPT_CONTENT_LENGTH
        ) {
          const safeTitle =
            typeof msg.payload.title === 'string' && msg.payload.title.trim()
              ? msg.payload.title.slice(0, MAX_SCRIPT_TITLE_LENGTH)
              : '匯入的講稿';
          finish({
            title: safeTitle,
            content: msg.payload.content,
          });
        }
      });
      conn.on('error', () => finish(null));
    });

    peer.on('error', () => finish(null));
  });
}
