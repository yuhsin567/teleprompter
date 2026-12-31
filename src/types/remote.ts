import type {
  FollowPreset,
  PrompterMode,
  PrompterSettings,
  PrompterTheme,
  SpeechStatus,
  TrackingState,
} from './teleprompter';
import type { TrackingStateWireCode } from '../engine/trackingState';

export interface RemoteSyncState {
  title: string;
  content: string;
  cursor: number;
  speakableCount: number;
  mode: PrompterMode;
  isRunning: boolean;
  speechStatus: SpeechStatus;
  fontSize: number;
  lineHeight: number;
  autoScrollSpeed: number;
  mirrorHorizontal: boolean;
  mirrorVertical: boolean;
  contentWidth: number;
  guideLinePosition: number;
  theme: PrompterTheme;
  showReadingGuide: boolean;
  dimReadText: boolean;
  scrollLeadLines: number;
  /** Normalized 0..1 scroll progress for keeping auto/manual modes synced across multiple iPads */
  scrollRatio: number;
  elapsedSec: number;
  liveTranscript: string;
  /** Optional voice alignment lock state (populated by protocol v2 delta ticks) */
  isAligned?: boolean;
  /** Optional 3-preset follow profile (v8 backward-compatible optional field) */
  followPreset?: FollowPreset;
  /** Optional 4-state minimal eye-line tracking indicator state (v8 backward-compatible) */
  trackingState?: TrackingState;
}

export interface RemoteCursorTick {
  cursor: number;
  ratio: number;
  sec: number;
  aligned: boolean;
  running: boolean;
  mode: PrompterMode;
  /** Optional 4-state tracking status (encoded to compact 1-byte `s` on the wire) */
  trackingState?: TrackingState;
  /** Optional compact wire code (`0..3` or `'t'|'w'|'c'|'r'`) */
  s?: TrackingStateWireCode;
}

export interface RemoteCursorTickWire {
  cursor: number;
  ratio: number;
  sec: number;
  aligned: boolean;
  running: boolean;
  mode: PrompterMode;
  s?: TrackingStateWireCode;
}

export interface RemoteTranscriptTick {
  liveTranscript: string;
  speechStatus?: SpeechStatus;
}

export type RemoteClientRole = 'mirror' | 'remote';

export type RemoteCommand =
  | { type: 'toggle-play' }
  | { type: 'set-mode'; mode: PrompterMode }
  | { type: 'jump-token'; tokenIndex: number }
  | { type: 'nudge-cursor'; delta: number }
  | { type: 'reset' }
  | { type: 'update-settings'; patch: Partial<PrompterSettings> }
  | { type: 'update-script'; title?: string; content: string }
  | { type: 'request-state' };

export type RemoteMessage =
  | { kind: 'state'; payload: RemoteSyncState }
  | ({ kind: 'cursor-tick' } & RemoteCursorTickWire)
  | ({ kind: 'transcript-tick' } & RemoteTranscriptTick)
  | {
      kind: 'hello';
      protocolVersion: 2;
      supportsDelta: true;
      role?: RemoteClientRole;
    }
  | { kind: 'command'; payload: RemoteCommand };

export type RemoteConnectionStatus = 'idle' | 'connecting' | 'ready' | 'connected' | 'error';
