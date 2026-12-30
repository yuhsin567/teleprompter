import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  ChevronRight,
  Eye,
  EyeOff,
  FlipHorizontal2,
  Gauge,
  Hand,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Minus,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Settings,
  Smartphone,
  Terminal,
  AlertTriangle,
} from 'lucide-react';
import { useTeleprompterStore } from '../store/useTeleprompterStore';
import { parseScript } from '../engine/tokenizer';
import { alignSpokenText } from '../engine/aligner';
import { WebSpeechProvider, type SpeechProvider } from '../services/speechProvider';
import { DeepgramSpeechProvider } from '../services/deepgramSpeechProvider';
import {
  AudioLevelMonitor,
  isAppleMobileBrowser,
  listAudioInputDevices,
  type AudioInputDevice,
} from '../services/audioMonitor';
import { ScreenWakeLock } from '../services/wakeLock';
import { RemoteHostSession } from '../services/remoteSync';
import {
  createScrollTelemetryTracker,
  isTelemetryEnabled,
  recordTelemetry,
} from '../utils/telemetry';
import type { PrompterMode, SpeechStatus } from '../types/teleprompter';
import type {
  RemoteCommand,
  RemoteConnectionStatus,
  RemoteSyncState,
} from '../types/remote';
import { SettingsDrawer } from './SettingsDrawer';
import { RemotePairingModal } from './RemotePairingModal';

interface PrompterViewProps {
  onExit: () => void;
}

const THEME_STYLES = {
  obsidian: {
    bg: 'bg-[#080a0f]',
    text: 'text-slate-100',
    readText: 'text-slate-500/45',
    activeBg: 'bg-cyan-400/20 text-cyan-200 ring-1 ring-cyan-400/40',
  },
  'pure-black': {
    bg: 'bg-black',
    text: 'text-[#f3f4f6]',
    readText: 'text-neutral-600/50',
    activeBg: 'bg-emerald-400/20 text-emerald-200 ring-1 ring-emerald-400/40',
  },
  'contrast-yellow': {
    bg: 'bg-black',
    text: 'text-amber-300',
    readText: 'text-amber-900/60',
    activeBg: 'bg-amber-300/25 text-white ring-1 ring-amber-300/60',
  },
} as const;

function formatClock(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = Math.floor(totalSeconds % 60);
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

/**
 * Compute an element's vertical offset relative to an ancestor container,
 * independent of CSS scale/mirror transforms.
 */
function getRelativeOffsetTop(el: HTMLElement, ancestor: HTMLElement): number {
  let top = 0;
  let node: HTMLElement | null = el;
  while (node && node !== ancestor) {
    top += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  return top;
}

export const PrompterView: React.FC<PrompterViewProps> = ({ onExit }) => {
  const scripts = useTeleprompterStore((s) => s.scripts);
  const activeScriptId = useTeleprompterStore((s) => s.activeScriptId);
  const settings = useTeleprompterStore((s) => s.settings);
  const updateSettings = useTeleprompterStore((s) => s.updateSettings);
  const updateScript = useTeleprompterStore((s) => s.updateScript);

  const activeDoc = useMemo(
    () => scripts.find((s) => s.id === activeScriptId) ?? scripts[0],
    [scripts, activeScriptId]
  );

  const parsed = useMemo(
    () => parseScript(activeDoc?.content ?? ''),
    [activeDoc?.content]
  );

  // Map every display segment (including cues, punctuation, spaces) to its nearest speakable token index
  const segmentTargetIndex = useMemo(() => {
    const map = new Map<string, number>();
    const allSegs = parsed.paragraphs.flatMap((p) => p.segments);
    let nextSpeakable = Math.max(0, parsed.speakableCount - 1);
    for (let i = allSegs.length - 1; i >= 0; i--) {
      const seg = allSegs[i];
      if (seg.kind === 'word' && seg.speakableStart !== undefined) {
        nextSpeakable = seg.speakableStart;
      }
      map.set(seg.id, nextSpeakable);
    }
    return map;
  }, [parsed]);

  const [mode, setMode] = useState<PrompterMode>('voice');
  const [isRunning, setIsRunning] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [speechStatus, setSpeechStatus] = useState<SpeechStatus>('idle');
  const [statusMessage, setStatusMessage] = useState('');
  const [liveTranscript, setLiveTranscript] = useState('');
  const [isAligned, setIsAligned] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [audioDevices, setAudioDevices] = useState<AudioInputDevice[]>([]);

  // Optional speech simulator popover for testing voice tracking without mic
  const [simOpen, setSimOpen] = useState(false);
  const [simInput, setSimInput] = useState('');

  // Chapter bookmark menu, 3-2-1 countdown, clean mode, live pace & Phone Remote Host state
  const [chaptersOpen, setChaptersOpen] = useState(false);
  const [countdownRemaining, setCountdownRemaining] = useState<number | null>(null);
  const [cleanMode, setCleanMode] = useState(false);
  const [liveWpm, setLiveWpm] = useState<number | null>(null);
  const [pinchFontBadge, setPinchFontBadge] = useState<number | null>(null);
  const [remoteModalOpen, setRemoteModalOpen] = useState(false);
  const [remoteRoomCode, setRemoteRoomCode] = useState('');
  const [remoteStatus, setRemoteStatus] = useState<RemoteConnectionStatus>('idle');
  const [remoteConnectedCount, setRemoteConnectedCount] = useState(0);
  const [remoteStatusMsg, setRemoteStatusMsg] = useState('');

  // Mutable refs for 60fps loop & speech callbacks without stale closures
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const segRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const cursorRef = useRef(0);
  const consecutiveMissesRef = useRef(0);
  const manualScrollUntilRef = useRef(0);
  const wheelSyncTimerRef = useRef<number | null>(null);
  const countdownTimerRef = useRef<number | null>(null);
  const speechProviderRef = useRef<SpeechProvider | null>(null);
  const audioMonitorRef = useRef<AudioLevelMonitor | null>(null);
  const wakeLockRef = useRef<ScreenWakeLock | null>(null);
  const remoteHostRef = useRef<RemoteHostSession | null>(null);
  const micActiveRef = useRef(false);
  const hasObservedMicSignalRef = useRef(false);
  const lastVoicePeakTsRef = useRef(0);
  const speechPulseTimerRef = useRef<number | null>(null);
  const paceSamplesRef = useRef<Array<{ ts: number; cursor: number }>>([]);
  const pinchStartDistRef = useRef<number | null>(null);
  const pinchStartFontRef = useRef(52);
  const pinchBadgeTimerRef = useRef<number | null>(null);
  const lastScrollBroadcastTsRef = useRef(0);
  const lastBroadcastRatioRef = useRef(-1);
  const telemetryCycleSeqRef = useRef(0);
  const telemetryCycleRef = useRef<{
    id: number;
    t_result: number;
    t_cursor: number;
    cursor: number;
  } | null>(null);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const isRunningRef = useRef(isRunning);
  isRunningRef.current = isRunning;
  const activeDocRef = useRef(activeDoc);
  activeDocRef.current = activeDoc;
  const parsedRef = useRef(parsed);
  parsedRef.current = parsed;
  const speechStatusRef = useRef(speechStatus);
  speechStatusRef.current = speechStatus;
  const elapsedSecRef = useRef(elapsedSec);
  elapsedSecRef.current = elapsedSec;
  const liveTranscriptRef = useRef(liveTranscript);
  liveTranscriptRef.current = liveTranscript;
  const countdownRef = useRef<number | null>(countdownRemaining);
  countdownRef.current = countdownRemaining;

  const refreshDevices = useCallback(async () => {
    const devices = await listAudioInputDevices();
    setAudioDevices(devices);
  }, []);

  // Initialize audio monitor & Screen Wake Lock
  useEffect(() => {
    const audio = new AudioLevelMonitor();
    const wakeLock = new ScreenWakeLock();

    audioMonitorRef.current = audio;
    wakeLockRef.current = wakeLock;

    wakeLock.acquire();
    refreshDevices();

    const onVisChange = () => {
      wakeLock.handleVisibilityChange();
    };
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };

    document.addEventListener('visibilitychange', onVisChange);
    document.addEventListener('fullscreenchange', onFullscreenChange);

    return () => {
      document.removeEventListener('visibilitychange', onVisChange);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      speechProviderRef.current?.stop();
      audio.stop();
      wakeLock.release();
      remoteHostRef.current?.destroy();
      remoteHostRef.current = null;
      if (wheelSyncTimerRef.current !== null) {
        window.clearTimeout(wheelSyncTimerRef.current);
      }
      if (countdownTimerRef.current !== null) {
        window.clearInterval(countdownTimerRef.current);
      }
      if (pinchBadgeTimerRef.current !== null) {
        window.clearTimeout(pinchBadgeTimerRef.current);
      }
      if (speechPulseTimerRef.current !== null) {
        window.clearTimeout(speechPulseTimerRef.current);
      }
    };
  }, [refreshDevices]);

  // Instantiate active speech provider (Browser native Web Speech API vs Deepgram Cloud STT)
  useEffect(() => {
    speechProviderRef.current?.stop();
    const provider: SpeechProvider =
      settings.speechEngine === 'deepgram'
        ? new DeepgramSpeechProvider(settings.deepgramApiKey, settings.selectedMicId)
        : new WebSpeechProvider();
    speechProviderRef.current = provider;

    if (settings.speechEngine === 'browser' && !provider.isSupported()) {
      setSpeechStatus('unsupported');
      setStatusMessage(
        '此瀏覽器不支援原生語音辨識，建議使用 Chrome / Edge，或於設定切至「Deepgram 雲端」／「定速捲動」。'
      );
    } else {
      setSpeechStatus('idle');
      setStatusMessage('');
    }

    if (isRunningRef.current && modeRef.current === 'voice') {
      audioMonitorRef.current?.stop();
      setMicLevel(0);
      isRunningRef.current = false;
      setIsRunning(false);
    }
  }, [settings.speechEngine, settings.deepgramApiKey, settings.selectedMicId]);

  // Keep speech provider language synced
  useEffect(() => {
    speechProviderRef.current?.setLanguage(settings.language);
  }, [settings.language]);

  // Elapsed timer when running
  useEffect(() => {
    if (!isRunning) return;
    const id = window.setInterval(() => {
      setElapsedSec((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [isRunning]);

  // Core voice alignment handler (shared by Web Speech API & Simulator)
  const processSpokenText = useCallback(
    (
      spokenText: string,
      receivedAt?: number,
      source: 'asr' | 'simulator' = 'asr'
    ) => {
      const telemetryOn = isTelemetryEnabled();
      const tResult = telemetryOn ? (receivedAt ?? performance.now()) : 0;
      if (telemetryOn) {
        recordTelemetry({
          type: 'speech_result',
          role: 'host',
          ts: tResult,
          t_result: tResult,
          cursor: cursorRef.current,
          scrollTop: scrollRef.current?.scrollTop ?? 0,
          missStreak: consecutiveMissesRef.current,
          source,
          mode: modeRef.current,
        });
      }

      setLiveTranscript(spokenText);
      const extraLookahead = Math.min(60, consecutiveMissesRef.current * 15);
      const result = alignSpokenText(
        parsed.speakableTokens,
        cursorRef.current,
        spokenText,
        settingsRef.current.sensitivity,
        extraLookahead
      );

      if (result.matched) {
        cursorRef.current = result.newCursor;
        setCursor(result.newCursor);
        consecutiveMissesRef.current = 0;
        setIsAligned(true);

        // Update live speaking pace (rolling 14-second window)
        const now = performance.now();
        if (telemetryOn) {
          const cycleId = ++telemetryCycleSeqRef.current;
          telemetryCycleRef.current = {
            id: cycleId,
            t_result: tResult,
            t_cursor: now,
            cursor: result.newCursor,
          };
          recordTelemetry({
            type: 'cursor_update',
            role: 'host',
            ts: now,
            t_result: tResult,
            t_cursor: now,
            cursor: result.newCursor,
            scrollTop: scrollRef.current?.scrollTop ?? 0,
            missStreak: consecutiveMissesRef.current,
            matched: true,
            source,
            mode: modeRef.current,
          });
        }
        const samples = paceSamplesRef.current;
        samples.push({ ts: now, cursor: result.newCursor });
        while (samples.length > 2 && now - samples[0].ts > 14000) {
          samples.shift();
        }
        const first = samples[0];
        const elapsedMs = now - first.ts;
        const deltaTokens = result.newCursor - first.cursor;
        if (elapsedMs >= 4000 && deltaTokens >= 8) {
          const wpm = Math.round(deltaTokens / (elapsedMs / 60000));
          setLiveWpm(Math.max(40, Math.min(500, wpm)));
        }
      } else {
        consecutiveMissesRef.current = Math.min(6, consecutiveMissesRef.current + 1);
        setIsAligned(false);
        if (telemetryOn) {
          recordTelemetry({
            type: 'cursor_update',
            role: 'host',
            t_result: tResult,
            cursor: cursorRef.current,
            scrollTop: scrollRef.current?.scrollTop ?? 0,
            missStreak: consecutiveMissesRef.current,
            matched: false,
            source,
            mode: modeRef.current,
          });
        }
      }
    },
    [parsed.speakableTokens]
  );

  // Start / Stop voice & audio monitoring
  const startVoiceTracking = useCallback(async () => {
    const speech = speechProviderRef.current;
    const audio = audioMonitorRef.current;
    if (!speech || !audio) return;

    setStatusMessage('');
    isRunningRef.current = true;
    setIsRunning(true);
    paceSamplesRef.current = [{ ts: performance.now(), cursor: cursorRef.current }];
    setLiveWpm(null);
    hasObservedMicSignalRef.current = false;
    lastVoicePeakTsRef.current = performance.now();

    const useExclusiveAppleSpeech =
      isAppleMobileBrowser() && settingsRef.current.speechEngine === 'browser';

    speech.start(settingsRef.current.language, {
      onResult: (evt) => {
        // Ignore results while 3-2-1 countdown is still active
        if (countdownRef.current !== null) return;
        if (modeRef.current === 'voice' && isRunningRef.current) {
          const tResult = isTelemetryEnabled() ? performance.now() : undefined;
          // On iOS/iPadOS where we avoid dual getUserMedia lockups, gently animate VU bars on speech activity
          if (useExclusiveAppleSpeech) {
            setMicLevel(0.68);
            if (speechPulseTimerRef.current !== null) {
              window.clearTimeout(speechPulseTimerRef.current);
            }
            speechPulseTimerRef.current = window.setTimeout(() => setMicLevel(0.12), 280);
          }

          // Ambient noise gate: ONLY suppress if mic monitor is actively running AND observed real audio
          const gate = settingsRef.current.micNoiseGate;
          if (
            !useExclusiveAppleSpeech &&
            gate > 0 &&
            micActiveRef.current &&
            hasObservedMicSignalRef.current &&
            performance.now() - lastVoicePeakTsRef.current > 1400
          ) {
            return;
          }
          processSpokenText(evt.combinedTranscript, tResult, 'asr');
        }
      },
      onStatusChange: (status, message) => {
        setSpeechStatus(status);
        setStatusMessage(message ?? '');
        if (status === 'error' || status === 'unsupported') {
          isRunningRef.current = false;
          setIsRunning(false);
          micActiveRef.current = false;
          audio.stop();
          setMicLevel(0);
        }
      },
    });

    // On iPadOS/iOS Safari using native Web Speech API, avoid opening a competing getUserMedia stream
    // that conflicts with iOS AVAudioSession on repeated start/stop toggles.
    if (useExclusiveAppleSpeech) {
      micActiveRef.current = false;
      setMicLevel(0.12);
      return;
    }

    const ok = await audio.start(
      (level) => {
        setMicLevel(level);
        if (level > 0.005) {
          hasObservedMicSignalRef.current = true;
        }
        if (level >= settingsRef.current.micNoiseGate) {
          lastVoicePeakTsRef.current = performance.now();
        }
      },
      settingsRef.current.selectedMicId || undefined
    );
    micActiveRef.current = ok;
    if (ok) {
      refreshDevices();
    }
  }, [processSpokenText, refreshDevices]);

  const stopVoiceTracking = useCallback(() => {
    speechProviderRef.current?.stop();
    audioMonitorRef.current?.stop();
    micActiveRef.current = false;
    hasObservedMicSignalRef.current = false;
    setMicLevel(0);
    isRunningRef.current = false;
    setIsRunning(false);
    setSpeechStatus('idle');
    setStatusMessage('');
    paceSamplesRef.current = [];
    setLiveWpm(null);
  }, []);

  const cancelCountdown = useCallback(() => {
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    countdownRef.current = null;
    setCountdownRemaining(null);
  }, []);

  const startPlaybackImmediately = useCallback(() => {
    cancelCountdown();
    if (modeRef.current === 'voice') {
      if (isRunningRef.current) {
        // Already primed during countdown on iOS/iPadOS — just flush pre-countdown buffer
        speechProviderRef.current?.clearBufferOnly?.();
        paceSamplesRef.current = [{ ts: performance.now(), cursor: cursorRef.current }];
      } else {
        void startVoiceTracking();
      }
    } else if (modeRef.current === 'auto') {
      isRunningRef.current = true;
      setIsRunning(true);
    }
  }, [cancelCountdown, startVoiceTracking]);

  const startWithOptionalCountdown = useCallback(() => {
    const secs = settingsRef.current.countdownSeconds;
    if (!secs || secs <= 0) {
      startPlaybackImmediately();
      return;
    }

    cancelCountdown();
    let remaining = secs;
    countdownRef.current = remaining;
    setCountdownRemaining(remaining);

    // On iOS/iPadOS Safari, prime Web Speech API synchronously inside the user's tap gesture
    // so the 3-2-1 timer never loses microphone permission; results are muted until countdown hits 0.
    if (modeRef.current === 'voice' && isAppleMobileBrowser()) {
      void startVoiceTracking();
    }

    countdownTimerRef.current = window.setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        startPlaybackImmediately();
      } else {
        countdownRef.current = remaining;
        setCountdownRemaining(remaining);
      }
    }, 1000);
  }, [cancelCountdown, startPlaybackImmediately, startVoiceTracking]);

  const togglePlayPause = useCallback(() => {
    if (countdownRef.current !== null) {
      // Pressing play again during countdown starts immediately
      startPlaybackImmediately();
      return;
    }
    if (modeRef.current === 'voice') {
      if (isRunningRef.current) {
        stopVoiceTracking();
      } else {
        startWithOptionalCountdown();
      }
    } else if (modeRef.current === 'auto') {
      if (isRunningRef.current) {
        isRunningRef.current = false;
        setIsRunning(false);
      } else {
        startWithOptionalCountdown();
      }
    }
  }, [startPlaybackImmediately, startWithOptionalCountdown, stopVoiceTracking]);

  const handleModeChange = useCallback(
    (nextMode: PrompterMode) => {
      if (nextMode === modeRef.current) return;
      cancelCountdown();
      // Stop active voice session when leaving voice mode
      if (modeRef.current === 'voice' && isRunningRef.current) {
        stopVoiceTracking();
      } else {
        isRunningRef.current = false;
        setIsRunning(false);
      }
      setMode(nextMode);
    },
    [cancelCountdown, stopVoiceTracking]
  );

  const jumpToToken = useCallback(
    (tokenIndex: number) => {
      if (wheelSyncTimerRef.current !== null) {
        window.clearTimeout(wheelSyncTimerRef.current);
        wheelSyncTimerRef.current = null;
      }
      const clamped = Math.max(0, Math.min(parsed.speakableTokens.length, tokenIndex));
      cursorRef.current = clamped;
      setCursor(clamped);
      consecutiveMissesRef.current = 0;
      manualScrollUntilRef.current = 0;
      setLiveTranscript('');
      setIsAligned(false);
      setSimInput('');
      paceSamplesRef.current = [{ ts: performance.now(), cursor: cursorRef.current }];
      setLiveWpm(null);

      // Flush stale ASR transcript buffer & restart recognizer cleanly so
      // clicking backwards/forwards immediately resumes voice following here.
      if (modeRef.current === 'voice' && isRunningRef.current) {
        speechProviderRef.current?.resetContext();
      }
    },
    [parsed.speakableTokens.length]
  );

  const handleReset = useCallback(() => {
    cancelCountdown();
    jumpToToken(0);
    setElapsedSec(0);
    setLiveTranscript('');
    setIsAligned(false);
    if (scrollRef.current) {
      scrollRef.current.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, [cancelCountdown, jumpToToken]);

  const jumpRelativeChapter = useCallback(
    (direction: -1 | 1) => {
      const chapters = parsedRef.current.chapters;
      if (chapters.length === 0) return;
      const cur = cursorRef.current;
      if (direction === 1) {
        const next = chapters.find((ch) => ch.targetTokenIndex > cur + 2);
        if (next) jumpToToken(next.targetTokenIndex);
      } else {
        // Find previous chapter before current cursor (allow 4-token grace to jump to earlier chapter)
        let prev = chapters[0];
        for (const ch of chapters) {
          if (ch.targetTokenIndex < Math.max(0, cur - 4)) {
            prev = ch;
          } else {
            break;
          }
        }
        jumpToToken(prev.targetTokenIndex);
      }
    },
    [jumpToToken]
  );

  // Build snapshot of state for Phone Remote & Multi-iPad Mirror Display sync
  const buildRemoteState = useCallback((): RemoteSyncState => {
    const s = settingsRef.current;
    const container = scrollRef.current;
    const maxScroll = container
      ? Math.max(0, container.scrollHeight - container.clientHeight)
      : 0;
    const scrollRatio =
      container && maxScroll > 0 ? Math.max(0, Math.min(1, container.scrollTop / maxScroll)) : 0;

    return {
      title: activeDocRef.current?.title ?? '提詞模式',
      content: activeDocRef.current?.content ?? '',
      cursor: cursorRef.current,
      speakableCount: parsedRef.current.speakableCount,
      mode: modeRef.current,
      isRunning: isRunningRef.current,
      speechStatus: speechStatusRef.current,
      fontSize: s.fontSize,
      lineHeight: s.lineHeight,
      autoScrollSpeed: s.autoScrollSpeed,
      mirrorHorizontal: s.mirrorHorizontal,
      mirrorVertical: s.mirrorVertical,
      contentWidth: s.contentWidth,
      guideLinePosition: s.guideLinePosition,
      theme: s.theme,
      showReadingGuide: s.showReadingGuide,
      dimReadText: s.dimReadText,
      scrollLeadLines: s.scrollLeadLines,
      scrollRatio,
      elapsedSec: elapsedSecRef.current,
      liveTranscript: liveTranscriptRef.current,
    };
  }, []);

  const handleRemoteCommandRef = useRef<(cmd: RemoteCommand) => void>(() => {});
  handleRemoteCommandRef.current = (cmd: RemoteCommand) => {
    switch (cmd.type) {
      case 'toggle-play':
        togglePlayPause();
        break;
      case 'set-mode':
        handleModeChange(cmd.mode);
        break;
      case 'jump-token':
        jumpToToken(cmd.tokenIndex);
        break;
      case 'nudge-cursor':
        jumpToToken(cursorRef.current + cmd.delta);
        break;
      case 'reset':
        handleReset();
        break;
      case 'update-settings':
        updateSettings(cmd.patch);
        break;
      case 'update-script': {
        const doc = activeDocRef.current;
        if (doc) {
          updateScript(doc.id, {
            title: cmd.title !== undefined ? cmd.title : doc.title,
            content: cmd.content,
          });
        }
        break;
      }
      case 'request-state':
        remoteHostRef.current?.broadcastState(buildRemoteState());
        break;
    }
  };

  const startRemoteHost = useCallback(() => {
    remoteHostRef.current?.destroy();
    const host = new RemoteHostSession({
      onStatusChange: (status, count, msg) => {
        setRemoteStatus(status);
        setRemoteConnectedCount(count);
        setRemoteStatusMsg(msg ?? '');
      },
      onCommand: (cmd) => handleRemoteCommandRef.current(cmd),
      getLatestState: buildRemoteState,
    });
    remoteHostRef.current = host;
    setRemoteRoomCode(host.roomCode);
  }, [buildRemoteState]);

  const stopRemoteHost = useCallback(() => {
    remoteHostRef.current?.destroy();
    remoteHostRef.current = null;
    setRemoteRoomCode('');
    setRemoteStatus('idle');
    setRemoteConnectedCount(0);
    setRemoteStatusMsg('');
  }, []);

  const openRemoteModal = useCallback(() => {
    if (!remoteHostRef.current) {
      startRemoteHost();
    }
    setRemoteModalOpen(true);
  }, [startRemoteHost]);

  // Broadcast state updates to connected phone remotes & secondary iPads whenever key state changes
  useEffect(() => {
    if (!remoteHostRef.current || remoteConnectedCount === 0) return;
    remoteHostRef.current.broadcastState(buildRemoteState());
  }, [
    remoteConnectedCount,
    activeDoc?.title,
    activeDoc?.content,
    cursor,
    mode,
    isRunning,
    speechStatus,
    settings.fontSize,
    settings.lineHeight,
    settings.autoScrollSpeed,
    settings.mirrorHorizontal,
    settings.mirrorVertical,
    settings.contentWidth,
    settings.guideLinePosition,
    settings.theme,
    settings.showReadingGuide,
    settings.dimReadText,
    settings.scrollLeadLines,
    elapsedSec,
    liveTranscript,
    buildRemoteState,
  ]);

  const toggleFullscreen = useCallback(async () => {
    if (!document.fullscreenElement) {
      await rootRef.current?.requestFullscreen?.().catch(() => {});
    } else {
      await document.exitFullscreen?.().catch(() => {});
    }
  }, []);

  // Re-anchor cursor to the segment currently aligned with the reading guide line after manual wheel scroll
  const syncCursorToViewport = useCallback(() => {
    const container = scrollRef.current;
    if (!container || parsed.speakableTokens.length === 0) return;

    const guideY =
      container.scrollTop +
      container.clientHeight * (settingsRef.current.guideLinePosition / 100);

    let bestIndex = cursorRef.current;
    let bestDist = Infinity;

    // Sample unique segment elements
    const seen = new Set<string>();
    for (const token of parsed.speakableTokens) {
      if (seen.has(token.segmentId)) continue;
      seen.add(token.segmentId);

      const el = segRefs.current.get(token.segmentId);
      if (!el) continue;

      const elCenter = getRelativeOffsetTop(el, container) + el.offsetHeight / 2;
      const dist = Math.abs(elCenter - guideY);
      if (dist < bestDist) {
        bestDist = dist;
        bestIndex = token.index;
      }
    }

    const prevCursor = cursorRef.current;
    cursorRef.current = bestIndex;
    setCursor(bestIndex);
    consecutiveMissesRef.current = 0;

    if (
      bestIndex !== prevCursor &&
      (bestIndex < prevCursor || Math.abs(bestIndex - prevCursor) >= 3)
    ) {
      setLiveTranscript('');
      setIsAligned(false);
      setSimInput('');
      paceSamplesRef.current = [{ ts: performance.now(), cursor: cursorRef.current }];
      setLiveWpm(null);
      if (modeRef.current === 'voice' && isRunningRef.current) {
        speechProviderRef.current?.resetContext();
      }
    }
  }, [parsed.speakableTokens]);

  const handleWheel = useCallback(() => {
    manualScrollUntilRef.current = performance.now() + 1200;
    if (modeRef.current === 'voice') {
      if (wheelSyncTimerRef.current !== null) {
        window.clearTimeout(wheelSyncTimerRef.current);
      }
      wheelSyncTimerRef.current = window.setTimeout(() => {
        syncCursorToViewport();
      }, 260);
    }
  }, [syncCursorToViewport]);

  // 60fps smooth scroll engine (handles voice-target damping & auto-scroll)
  useEffect(() => {
    let rafId = 0;
    let lastTs = performance.now();
    const scrollTracker = createScrollTelemetryTracker('host');

    const frame = (now: number) => {
      const dt = Math.min(0.08, (now - lastTs) / 1000);
      lastTs = now;

      const container = scrollRef.current;
      if (container) {
        const currentMode = modeRef.current;

        if (currentMode === 'voice' && now > manualScrollUntilRef.current) {
          const tokens = parsed.speakableTokens;
          if (tokens.length > 0) {
            const targetIdx = Math.min(cursorRef.current, tokens.length - 1);
            const segId = tokens[targetIdx]?.segmentId;
            const el = segId ? segRefs.current.get(segId) : undefined;

            if (el) {
              const guidePx =
                container.clientHeight * (settingsRef.current.guideLinePosition / 100);
              const linePx = settingsRef.current.fontSize * settingsRef.current.lineHeight;
              const leadPx = settingsRef.current.scrollLeadLines * linePx;
              const elTop = getRelativeOffsetTop(el, container);
              const desiredScroll = Math.max(
                0,
                elTop - guidePx + el.offsetHeight * 0.5 + leadPx
              );

              const prevScrollTop = container.scrollTop;
              const diff = desiredScroll - prevScrollTop;
              if (Math.abs(diff) > 0.6) {
                const factor = 1 - Math.exp(-8.5 * dt);
                container.scrollTop += diff * factor;
              }

              if (isTelemetryEnabled()) {
                const cycle = telemetryCycleRef.current;
                scrollTracker.observe({
                  desiredScroll,
                  prevScrollTop,
                  afterScrollTop: container.scrollTop,
                  maxScroll: Math.max(0, container.scrollHeight - container.clientHeight),
                  cursor: cursorRef.current,
                  missStreak: consecutiveMissesRef.current,
                  mode: currentMode,
                  cycleId: cycle?.id,
                  t_result: cycle?.t_result,
                  t_cursor: cycle?.t_cursor,
                });
              }
            }
          }
        } else if (
          currentMode === 'auto' &&
          isRunningRef.current &&
          now > manualScrollUntilRef.current
        ) {
          const maxScroll = container.scrollHeight - container.clientHeight;
          if (container.scrollTop < maxScroll) {
            container.scrollTop += settingsRef.current.autoScrollSpeed * dt;
          } else {
            setIsRunning(false);
          }
        }

        // In auto/manual modes, broadcast scrollRatio (~12 Hz) so secondary iPads stay in lockstep
        if (
          remoteHostRef.current &&
          currentMode !== 'voice' &&
          now - lastScrollBroadcastTsRef.current >= 80
        ) {
          const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
          const ratio = maxScroll > 0 ? container.scrollTop / maxScroll : 0;
          if (Math.abs(ratio - lastBroadcastRatioRef.current) > 0.002) {
            lastBroadcastRatioRef.current = ratio;
            lastScrollBroadcastTsRef.current = now;
            remoteHostRef.current.broadcastState(buildRemoteState());
          }
        }
      }

      rafId = window.requestAnimationFrame(frame);
    };

    rafId = window.requestAnimationFrame(frame);
    return () => window.cancelAnimationFrame(rafId);
  }, [parsed.speakableTokens]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }

      if (
        e.code === 'Space' ||
        e.key === 'b' ||
        e.key === 'B' ||
        e.key === '.' ||
        e.key === 'F5' ||
        e.key === 'MediaPlayPause'
      ) {
        e.preventDefault();
        togglePlayPause();
      } else if (e.key === 'Escape') {
        if (countdownRef.current !== null) {
          cancelCountdown();
          if (modeRef.current === 'voice' && isRunningRef.current) {
            stopVoiceTracking();
          }
        } else if (cleanMode) {
          setCleanMode(false);
        } else if (remoteModalOpen) {
          setRemoteModalOpen(false);
        } else if (chaptersOpen) {
          setChaptersOpen(false);
        } else if (settingsOpen) {
          setSettingsOpen(false);
        } else if (simOpen) {
          setSimOpen(false);
        } else {
          stopVoiceTracking();
          onExit();
        }
      } else if (e.key === 'h' || e.key === 'H') {
        e.preventDefault();
        setCleanMode((v) => !v);
      } else if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        handleReset();
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        updateSettings({ mirrorHorizontal: !settingsRef.current.mirrorHorizontal });
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        toggleFullscreen();
      } else if (e.key === '[') {
        e.preventDefault();
        jumpRelativeChapter(-1);
      } else if (e.key === ']') {
        e.preventDefault();
        jumpRelativeChapter(1);
      } else if (e.key === 'ArrowDown' || e.key === 'PageDown' || e.key === 'ArrowRight') {
        e.preventDefault();
        if (modeRef.current === 'auto') {
          updateSettings({
            autoScrollSpeed: Math.min(220, settingsRef.current.autoScrollSpeed + 10),
          });
        } else {
          jumpToToken(cursorRef.current + 12);
        }
      } else if (
        e.key === 'ArrowUp' ||
        e.key === 'PageUp' ||
        e.key === 'ArrowLeft' ||
        e.key === 'Backspace'
      ) {
        e.preventDefault();
        if (modeRef.current === 'auto') {
          updateSettings({
            autoScrollSpeed: Math.max(15, settingsRef.current.autoScrollSpeed - 10),
          });
        } else {
          jumpToToken(cursorRef.current - 12);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    togglePlayPause,
    cancelCountdown,
    cleanMode,
    remoteModalOpen,
    chaptersOpen,
    settingsOpen,
    simOpen,
    stopVoiceTracking,
    onExit,
    handleReset,
    updateSettings,
    toggleFullscreen,
    jumpToToken,
    jumpRelativeChapter,
  ]);

  // Native non-passive pinch-to-zoom font size & iOS Safari page-zoom blocker
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const onGesture = (e: Event) => {
      e.preventDefault();
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        e.preventDefault();
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        pinchStartDistRef.current = Math.hypot(dx, dy);
        pinchStartFontRef.current = settingsRef.current.fontSize;
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        e.preventDefault();
        if (!pinchStartDistRef.current) return;
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.hypot(dx, dy);
        const scale = dist / Math.max(20, pinchStartDistRef.current);
        const nextFont = Math.max(
          28,
          Math.min(160, Math.round((pinchStartFontRef.current * scale) / 2) * 2)
        );
        if (nextFont !== settingsRef.current.fontSize) {
          updateSettings({ fontSize: nextFont });
          setPinchFontBadge(nextFont);
          if (pinchBadgeTimerRef.current !== null) {
            window.clearTimeout(pinchBadgeTimerRef.current);
          }
          pinchBadgeTimerRef.current = window.setTimeout(() => {
            setPinchFontBadge(null);
          }, 900);
        }
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) {
        pinchStartDistRef.current = null;
      }
    };

    el.addEventListener('touchstart', onTouchStart, { passive: false });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd);
    el.addEventListener('touchcancel', onTouchEnd);
    document.addEventListener('gesturestart', onGesture, { passive: false });
    document.addEventListener('gesturechange', onGesture, { passive: false });
    document.addEventListener('gestureend', onGesture, { passive: false });

    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
      document.removeEventListener('gesturestart', onGesture);
      document.removeEventListener('gesturechange', onGesture);
      document.removeEventListener('gestureend', onGesture);
    };
  }, [updateSettings]);

  const theme = THEME_STYLES[settings.theme];
  const progressPct =
    parsed.speakableCount > 0
      ? Math.min(100, Math.round((cursor / parsed.speakableCount) * 100))
      : 0;

  const remainingTokens = Math.max(0, parsed.speakableCount - cursor);
  const estRemainingSec = Math.round(
    (remainingTokens / Math.max(60, settings.wordsPerMinute)) * 60
  );

  const mirrorTransform = [
    settings.mirrorHorizontal ? 'scaleX(-1)' : '',
    settings.mirrorVertical ? 'scaleY(-1)' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      ref={rootRef}
      className={`relative flex h-[100dvh] w-screen flex-col overflow-hidden ${theme.bg} pt-[var(--pwa-safe-top)] pb-[var(--pwa-safe-bottom)] select-none`}
    >
      {/* Top Progress Hairline */}
      <div className="h-1 w-full bg-white/5">
        <div
          className="h-full bg-gradient-to-r from-cyan-400 to-emerald-400 transition-all duration-300"
          style={{ width: `${progressPct}%` }}
        />
      </div>

      {/* Top Broadcast Control Bar (hidden in Zen / Clean filming mode) */}
      {!cleanMode && (
      <header className="z-30 flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#0d1017] px-2.5 py-2 sm:gap-3 sm:px-4 sm:py-2.5">
        {/* Left: Back + Title + Timer */}
        <div className="flex items-center gap-2 sm:gap-3">
          <button
            type="button"
            onClick={() => {
              stopVoiceTracking();
              onExit();
            }}
            title="返回編輯"
            className="flex items-center gap-1.5 rounded-lg bg-white/5 px-2 py-1.5 text-xs font-medium text-slate-300 ring-1 ring-white/10 transition hover:bg-white/10 hover:text-white sm:px-2.5 cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" />
            <span className="hidden sm:inline">返回編輯</span>
          </button>

          <div className="hidden max-w-44 truncate text-sm font-semibold text-white lg:block">
            {activeDoc?.title || '提詞模式'}
          </div>

          <div className="flex items-center gap-1.5 rounded-lg bg-black/40 px-2 py-1 text-[11px] ring-1 ring-white/10 sm:gap-2 sm:px-2.5 sm:text-xs">
            <span className="font-mono-num font-semibold text-cyan-300">
              {formatClock(elapsedSec)}
            </span>
            <span className="hidden text-slate-600 sm:inline">/</span>
            <span className="font-mono-num hidden text-slate-400 sm:inline" title="預估剩餘講時">
              剩餘 {formatClock(estRemainingSec)}
            </span>
            <span className="font-mono-num text-[11px] text-emerald-400">
              {progressPct}%
            </span>
          </div>
        </div>

        {/* Center: Mode switcher + Play/Pause + Reset */}
        <div className="order-3 flex w-full items-center justify-between gap-1.5 sm:order-none sm:w-auto sm:justify-center sm:gap-2">
          <div className="flex rounded-xl bg-black/50 p-0.5 ring-1 ring-white/10 sm:p-1">
            {(
              [
                { id: 'voice', label: '語音', fullLabel: '語音跟隨', icon: Mic },
                { id: 'auto', label: '定速', fullLabel: '定速捲動', icon: Gauge },
                { id: 'manual', label: '手動', fullLabel: '手動', icon: Hand },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              const active = mode === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleModeChange(item.id)}
                  className={`flex items-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-medium transition sm:gap-1.5 sm:px-2.5 sm:text-xs cursor-pointer ${
                    active
                      ? 'bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-400/40'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span className="sm:hidden">{item.label}</span>
                  <span className="hidden sm:inline">{item.fullLabel}</span>
                </button>
              );
            })}
          </div>

          {mode !== 'manual' && (
            <button
              type="button"
              onClick={togglePlayPause}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-bold shadow-lg transition sm:flex-none sm:px-4 sm:py-2 cursor-pointer ${
                isRunning
                  ? 'bg-rose-500 text-white shadow-rose-500/25 hover:bg-rose-400'
                  : 'bg-gradient-to-r from-cyan-400 to-emerald-400 text-slate-950 shadow-cyan-500/25 hover:brightness-110'
              }`}
            >
              {mode === 'voice' ? (
                isRunning ? (
                  <>
                    <MicOff className="h-4 w-4" />
                    暫停
                  </>
                ) : (
                  <>
                    <Mic className="h-4 w-4" />
                    <span className="sm:hidden">開始</span>
                    <span className="hidden sm:inline">開始收音跟隨</span>
                  </>
                )
              ) : isRunning ? (
                <>
                  <Pause className="h-4 w-4" />
                  暫停
                </>
              ) : (
                <>
                  <Play className="h-4 w-4" />
                  開始
                </>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={handleReset}
            title="回到開頭 (R)"
            className="rounded-lg bg-white/5 p-1.5 text-slate-300 ring-1 ring-white/10 transition hover:bg-white/10 hover:text-white sm:p-2 cursor-pointer"
          >
            <RotateCcw className="h-4 w-4" />
          </button>
        </div>

        {/* Right: Quick Font Size, Remote, Chapters, Mirror, Simulator, Fullscreen, Settings */}
        <div className="flex items-center gap-1 sm:gap-1.5">
          <div className="hidden items-center rounded-lg bg-white/5 ring-1 ring-white/10 sm:flex">
            <button
              type="button"
              onClick={() =>
                updateSettings({ fontSize: Math.max(28, settings.fontSize - 4) })
              }
              title="縮小字體"
              className="p-1.5 text-slate-300 hover:bg-white/10 hover:text-white cursor-pointer"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <span className="font-mono-num px-1.5 text-[11px] text-slate-300">
              {settings.fontSize}
            </span>
            <button
              type="button"
              onClick={() =>
                updateSettings({ fontSize: Math.min(160, settings.fontSize + 4) })
              }
              title="放大字體"
              className="p-1.5 text-slate-300 hover:bg-white/10 hover:text-white cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={openRemoteModal}
            title="多機連線：手機遙控與副 iPad 同步螢幕"
            className={`relative flex items-center gap-1 rounded-lg px-2 py-2 text-xs font-medium ring-1 transition cursor-pointer ${
              remoteConnectedCount > 0
                ? 'bg-emerald-500/20 text-emerald-300 ring-emerald-400/50'
                : remoteRoomCode
                ? 'bg-cyan-500/15 text-cyan-300 ring-cyan-400/40'
                : 'bg-white/5 text-slate-300 ring-white/10 hover:bg-white/10'
            }`}
          >
            <Smartphone className="h-4 w-4" />
            <span className="hidden lg:inline">多機</span>
            {remoteConnectedCount > 0 && (
              <span className="font-mono-num rounded bg-emerald-400/20 px-1 text-[10px] font-bold text-emerald-200">
                {remoteConnectedCount}
              </span>
            )}
          </button>

          {parsed.chapters.length > 0 && (
            <div className="relative">
              <button
                type="button"
                onClick={() => setChaptersOpen((v) => !v)}
                title="段落書籤快速跳轉 ([ / ])"
                className={`flex items-center gap-1 rounded-lg px-2 py-2 text-xs font-medium ring-1 transition cursor-pointer ${
                  chaptersOpen
                    ? 'bg-cyan-500/20 text-cyan-300 ring-cyan-400/40'
                    : 'bg-white/5 text-slate-300 ring-white/10 hover:bg-white/10'
                }`}
              >
                <Bookmark className="h-4 w-4" />
                <span className="hidden xl:inline">章節</span>
              </button>

              {chaptersOpen && (
                <>
                  <div
                    onClick={() => setChaptersOpen(false)}
                    className="fixed inset-0 z-40"
                  />
                  <div className="fixed left-3 right-3 top-[calc(var(--pwa-safe-top)+3.5rem)] z-50 rounded-xl border border-white/15 bg-[#11151d] p-2.5 shadow-2xl sm:absolute sm:left-auto sm:right-0 sm:top-full sm:mt-2 sm:w-64">
                    <div className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                      段落書籤（NG 快速重唸）
                    </div>
                    <div className="mt-1 max-h-64 space-y-1 overflow-y-auto">
                      {parsed.chapters.map((ch) => (
                        <button
                          key={ch.id}
                          type="button"
                          onClick={() => {
                            jumpToToken(ch.targetTokenIndex);
                            setChaptersOpen(false);
                          }}
                          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-slate-200 transition hover:bg-cyan-500/15 hover:text-cyan-200 cursor-pointer"
                        >
                          <Bookmark className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
                          <span className="truncate">{ch.title}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={() =>
              updateSettings({ mirrorHorizontal: !settings.mirrorHorizontal })
            }
            title="水平鏡像翻轉 (M)"
            className={`rounded-lg p-2 ring-1 transition cursor-pointer ${
              settings.mirrorHorizontal
                ? 'bg-cyan-500/20 text-cyan-300 ring-cyan-400/40'
                : 'bg-white/5 text-slate-300 ring-white/10 hover:bg-white/10'
            }`}
          >
            <FlipHorizontal2 className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={() => setSimOpen((v) => !v)}
            title="無麥克風模擬說話測試"
            className={`hidden rounded-lg p-2 ring-1 transition sm:inline-flex cursor-pointer ${
              simOpen
                ? 'bg-amber-500/20 text-amber-300 ring-amber-400/40'
                : 'bg-white/5 text-slate-300 ring-white/10 hover:bg-white/10'
            }`}
          >
            <Terminal className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={toggleFullscreen}
            title="切換全螢幕 (F)"
            className="hidden rounded-lg bg-white/5 p-2 text-slate-300 ring-1 ring-white/10 transition hover:bg-white/10 hover:text-white sm:inline-flex cursor-pointer"
          >
            {isFullscreen ? (
              <Minimize2 className="h-4 w-4" />
            ) : (
              <Maximize2 className="h-4 w-4" />
            )}
          </button>

          <button
            type="button"
            onClick={() => setCleanMode(true)}
            title="純淨拍攝模式：隱藏上下工具列 (H)"
            className="rounded-lg bg-white/5 p-2 text-slate-300 ring-1 ring-white/10 transition hover:bg-white/10 hover:text-white cursor-pointer"
          >
            <EyeOff className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            title="開啟進階設定"
            className="rounded-lg bg-white/5 p-2 text-slate-300 ring-1 ring-white/10 transition hover:bg-white/10 hover:text-white cursor-pointer"
          >
            <Settings className="h-4 w-4" />
          </button>
        </div>
      </header>
      )}

      {/* Discreet corner controls when Zen / Clean filming mode is active */}
      {cleanMode && (
        <div className="fixed right-3 top-[calc(var(--pwa-safe-top)+0.75rem)] z-40 flex items-center gap-1.5 opacity-40 transition hover:opacity-100">
          {mode !== 'manual' && (
            <button
              type="button"
              onClick={togglePlayPause}
              title="開始／暫停"
              className={`rounded-full p-2.5 shadow-lg ring-1 cursor-pointer ${
                isRunning
                  ? 'bg-rose-500/80 text-white ring-rose-400/50'
                  : 'bg-cyan-500/80 text-slate-950 ring-cyan-300/60'
              }`}
            >
              {isRunning ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
            </button>
          )}
          <button
            type="button"
            onClick={() => setCleanMode(false)}
            title="顯示控制列 (H / Esc)"
            className="flex items-center gap-1 rounded-full bg-black/75 px-3 py-2 text-xs font-medium text-slate-200 ring-1 ring-white/20 cursor-pointer"
          >
            <Eye className="h-4 w-4 text-cyan-300" />
            顯示工具列
          </button>
        </div>
      )}

      {/* Optional Speech Simulation Bar (great for testing alignment without a mic) */}
      {simOpen && (
        <div className="z-20 flex flex-wrap items-center gap-2 border-b border-amber-500/20 bg-amber-950/30 px-4 py-2 text-xs">
          <span className="font-semibold text-amber-300">模擬語音輸入測試：</span>
          <input
            type="text"
            value={simInput}
            onChange={(e) => {
              setSimInput(e.target.value);
              if (e.target.value.trim().length >= 2) {
                processSpokenText(e.target.value, undefined, 'simulator');
              }
            }}
            placeholder="在此輸入你講的話（支援同音錯字、跳句），即時觀察提詞機如何跟隨…"
            className="min-w-64 flex-1 rounded-lg border border-amber-500/30 bg-black/60 px-3 py-1.5 text-sm text-white outline-none focus:border-amber-400"
          />
          <button
            type="button"
            onClick={() => {
              setSimInput('');
              setLiveTranscript('');
            }}
            className="rounded-lg bg-white/10 px-2.5 py-1.5 text-slate-200 hover:bg-white/20 cursor-pointer"
          >
            清除
          </button>
        </div>
      )}

      {/* Error / Warning Banner */}
      {statusMessage && (
        <div className="z-20 flex items-center justify-center gap-2 border-b border-rose-500/25 bg-rose-950/50 px-4 py-2 text-xs text-rose-200">
          <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
          <span>{statusMessage}</span>
        </div>
      )}

      {/* Main Prompter Stage */}
      <div className="relative flex-1 overflow-hidden">
        {/* Reading Focus Guide Line */}
        {settings.showReadingGuide && (
          <div
            className="pointer-events-none absolute inset-x-0 z-10 flex items-center"
            style={{ top: `${settings.guideLinePosition}%`, transform: 'translateY(-50%)' }}
          >
            <div className="flex items-center pl-2 text-cyan-400/80">
              <ChevronRight className="h-7 w-7" strokeWidth={2.5} />
            </div>
            <div className="h-px flex-1 bg-gradient-to-r from-cyan-400/40 via-cyan-400/12 to-cyan-400/40" />
            <div className="flex items-center pr-2 text-cyan-400/80 rotate-180">
              <ChevronRight className="h-7 w-7" strokeWidth={2.5} />
            </div>
          </div>
        )}

        {/* Top & Bottom subtle edge fade */}
        <div className="pointer-events-none absolute inset-x-0 top-0 z-10 h-6 bg-gradient-to-b from-black/45 to-transparent" />
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-14 bg-gradient-to-t from-black/65 to-transparent" />

        {/* Scrollable Script Container */}
        <div
          ref={scrollRef}
          onWheel={handleWheel}
          data-testid="prompter-scroll-container"
          data-cursor={cursor}
          className="prompter-scroll-hide relative h-full w-full touch-pan-y overflow-y-auto"
        >
          <div
            className="mx-auto transition-[max-width] duration-200"
            style={{
              maxWidth: `${settings.contentWidth}%`,
              paddingTop: `${settings.guideLinePosition}vh`,
              paddingBottom: '68vh',
              paddingLeft: '1.5rem',
              paddingRight: '1.5rem',
              transform: mirrorTransform || undefined,
            }}
          >
            <div
              className={`font-medium tracking-wide ${theme.text}`}
              style={{
                fontSize: `${settings.fontSize}px`,
                lineHeight: settings.lineHeight,
              }}
            >
              {parsed.paragraphs.map((para) => {
                if (para.segments.length === 0) {
                  return <div key={para.index} className="h-[0.65em]" />;
                }

                return (
                  <p key={para.index} className="mb-[0.6em] break-words">
                    {para.segments.map((seg) => {
                      const targetToken = segmentTargetIndex.get(seg.id) ?? 0;

                      if (seg.kind === 'chapter') {
                        return (
                          <span
                            key={seg.id}
                            onClick={() => jumpToToken(targetToken)}
                            title="點擊從此段落開頭繼續跟隨"
                            className="my-2 inline-flex cursor-pointer items-center gap-2 rounded-xl border border-cyan-400/35 bg-cyan-500/15 px-3 py-1 align-middle text-[0.55em] font-bold tracking-normal text-cyan-300 transition hover:bg-cyan-500/25"
                          >
                            <Bookmark className="h-[0.95em] w-[0.95em]" />
                            {seg.text}
                          </span>
                        );
                      }

                      if (seg.kind === 'cue') {
                        return (
                          <span
                            key={seg.id}
                            onClick={() => jumpToToken(targetToken)}
                            title="點擊從這裡繼續跟隨"
                            className="mx-1.5 inline-block cursor-pointer rounded-lg border border-amber-400/35 bg-amber-500/15 px-2.5 py-0.5 align-middle text-[0.58em] font-semibold leading-snug text-amber-300 transition hover:bg-amber-500/25"
                          >
                            {seg.text}
                          </span>
                        );
                      }

                      if (seg.kind === 'space' || seg.kind === 'punct') {
                        return (
                          <span
                            key={seg.id}
                            onClick={() => jumpToToken(targetToken)}
                            className="cursor-pointer opacity-85"
                          >
                            {seg.text}
                          </span>
                        );
                      }

                      const start = seg.speakableStart ?? 0;
                      const end = seg.speakableEnd ?? start + 1;
                      const isRead = end <= cursor;
                      const isCurrent = start <= cursor && cursor < end;
                      const isNextFew = start > cursor && start <= cursor + 2;

                      let segClass = 'cursor-pointer rounded-md transition-colors duration-200 hover:bg-white/10';
                      if (isCurrent) {
                        segClass += ` px-0.5 ${theme.activeBg}`;
                      } else if (isRead && settings.dimReadText) {
                        segClass += ` ${theme.readText}`;
                      } else if (isNextFew) {
                        segClass += ' text-white';
                      }

                      return (
                        <span
                          key={seg.id}
                          ref={(node) => {
                            if (node) segRefs.current.set(seg.id, node);
                            else segRefs.current.delete(seg.id);
                          }}
                          data-token-index={start}
                          data-active={isCurrent ? 'true' : 'false'}
                          onClick={() => jumpToToken(start)}
                          title="點擊從這裡繼續跟隨"
                          className={segClass}
                        >
                          {seg.text}
                        </span>
                      );
                    })}
                  </p>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Bottom Live Telemetry & Transcript Footer */}
      {!cleanMode && (
      <footer className="z-20 flex flex-wrap items-center justify-between gap-3 border-t border-white/10 bg-[#0c0f15] px-4 py-2.5 text-xs">
        {/* Left: Mic Status + Real-time VU Meter */}
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <span
              className={`h-2.5 w-2.5 rounded-full ${
                mode === 'voice' && isRunning
                  ? speechStatus === 'listening'
                    ? 'animate-pulse bg-emerald-400 shadow-[0_0_8px_#34d399]'
                    : 'animate-pulse bg-amber-400'
                  : mode === 'auto' && isRunning
                  ? 'bg-cyan-400'
                  : 'bg-slate-600'
              }`}
            />
            <span className="font-medium text-slate-200">
              {mode === 'voice'
                ? isRunning
                  ? speechStatus === 'reconnecting'
                    ? '語音重連中…'
                    : '麥克風即時跟隨中'
                  : '待命中（按空白鍵開始）'
                : mode === 'auto'
                ? isRunning
                  ? `定速捲動 (${settings.autoScrollSpeed} px/s)`
                  : '定速模式已暫停'
                : '手動捲動模式'}
            </span>
          </div>

          {/* 10-bar VU meter */}
          {mode === 'voice' && (
            <div className="flex h-4 items-end gap-0.5" title="麥克風收音音量">
              {Array.from({ length: 10 }).map((_, idx) => {
                const threshold = (idx + 1) / 10;
                const lit = micLevel >= threshold * 0.85;
                const barColor =
                  idx >= 8
                    ? 'bg-rose-400'
                    : idx >= 6
                    ? 'bg-amber-400'
                    : 'bg-emerald-400';
                return (
                  <div
                    key={idx}
                    className={`w-1 rounded-full transition-all duration-75 ${
                      lit ? barColor : 'bg-white/10'
                    }`}
                    style={{ height: `${35 + idx * 6.5}%` }}
                  />
                );
              })}
            </div>
          )}

          {/* Live Speaking Pace (WPM) Meter */}
          {mode === 'voice' && liveWpm !== null && (
            <div
              title={`目標語速 ${settings.wordsPerMinute} 字/分`}
              className={`font-mono-num flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1 ${
                liveWpm > settings.wordsPerMinute * 1.2
                  ? 'bg-amber-500/20 text-amber-300 ring-amber-400/40'
                  : liveWpm < settings.wordsPerMinute * 0.75
                  ? 'bg-cyan-500/15 text-cyan-300 ring-cyan-400/35'
                  : 'bg-emerald-500/15 text-emerald-300 ring-emerald-400/35'
              }`}
            >
              <span>{liveWpm} 字/分</span>
              <span className="hidden sm:inline">
                {liveWpm > settings.wordsPerMinute * 1.2
                  ? '· 略快'
                  : liveWpm < settings.wordsPerMinute * 0.75
                  ? '· 略慢'
                  : '· 適中'}
              </span>
            </div>
          )}
        </div>

        {/* Center: Live ASR Transcript Preview */}
        {settings.showLiveTranscript && (
          <div className="flex min-w-0 flex-1 items-center justify-center gap-2 px-2">
            {liveTranscript ? (
              <div className="flex max-w-xl items-center gap-2 truncate rounded-full bg-white/5 px-3 py-1 ring-1 ring-white/10">
                <span
                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                    isAligned
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : 'bg-amber-500/20 text-amber-300'
                  }`}
                >
                  {isAligned ? '已鎖定' : '等待對齊'}
                </span>
                <span className="truncate text-slate-300">
                  「{liveTranscript.slice(-42)}」
                </span>
              </div>
            ) : (
              <span className="hidden text-slate-500 sm:inline">
                點擊任一字詞即可重新定位 · 臨場發揮時畫面會自動等待你回到講稿
              </span>
            )}
          </div>
        )}

        {/* Right: Keyboard hints */}
        <div className="hidden items-center gap-2 text-[11px] text-slate-500 lg:flex">
          <kbd className="rounded bg-white/5 px-1.5 py-0.5 text-slate-300">Space</kbd>
          <span>開始/暫停</span>
          <span>·</span>
          <kbd className="rounded bg-white/5 px-1.5 py-0.5 text-slate-300">M</kbd>
          <span>鏡像</span>
          <span>·</span>
          <kbd className="rounded bg-white/5 px-1.5 py-0.5 text-slate-300">F</kbd>
          <span>全螢幕</span>
          <span>·</span>
          <kbd className="rounded bg-white/5 px-1.5 py-0.5 text-slate-300">H</kbd>
          <span>純淨</span>
          <span>·</span>
          <kbd className="rounded bg-white/5 px-1.5 py-0.5 text-slate-300">R</kbd>
          <span>歸零</span>
        </div>
      </footer>
      )}

      {/* Pinch-to-zoom font size floating toast */}
      {pinchFontBadge !== null && (
        <div className="pointer-events-none fixed left-1/2 top-1/2 z-50 -translate-x-1/2 -translate-y-1/2 rounded-2xl bg-black/80 px-5 py-3 text-center shadow-2xl ring-1 ring-cyan-400/40">
          <div className="font-mono-num text-2xl font-bold text-cyan-300">
            {pinchFontBadge} px
          </div>
          <div className="text-xs text-slate-300">
            約 {Math.round(pinchFontBadge * 0.75)} pt
          </div>
        </div>
      )}

      {/* 3-2-1 Countdown Overlay */}
      {countdownRemaining !== null && (
        <div
          onClick={startPlaybackImmediately}
          className="fixed inset-0 z-40 flex flex-col items-center justify-center bg-black/75 backdrop-blur-xs cursor-pointer"
        >
          <div className="flex h-44 w-44 items-center justify-center rounded-full border-4 border-cyan-400/70 bg-cyan-500/15 shadow-[0_0_60px_rgba(34,211,238,0.35)]">
            <span className="font-mono-num text-8xl font-extrabold text-cyan-200">
              {countdownRemaining}
            </span>
          </div>
          <p className="mt-5 text-sm font-medium text-slate-200">
            準備看鏡頭… 點擊畫面或按 Space 立即開始 · 按 Esc 取消
          </p>
        </div>
      )}

      {/* Remote Pairing QR Modal */}
      <RemotePairingModal
        open={remoteModalOpen}
        onClose={() => setRemoteModalOpen(false)}
        roomCode={remoteRoomCode}
        status={remoteStatus}
        connectedCount={remoteConnectedCount}
        statusMessage={remoteStatusMsg}
        onRestartSession={startRemoteHost}
        onStopSession={stopRemoteHost}
      />

      {/* Settings Slide-over */}
      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        audioDevices={audioDevices}
        onRefreshDevices={refreshDevices}
      />
    </div>
  );
};
