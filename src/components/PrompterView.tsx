import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Bookmark,
  CornerUpLeft,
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
  X,
} from 'lucide-react';
import { useTeleprompterStore } from '../store/useTeleprompterStore';
import { parseScript } from '../engine/tokenizer';
import {
  alignDualTrackTranscript,
  alignSpokenText,
  computeExtraLookahead,
  createDualTrackTranscriptState,
  nextConsecutiveMisses,
  resetDualTrackTranscriptState,
} from '../engine/aligner';
import {
  FOLLOW_PRESETS,
  FOLLOW_PRESET_ORDER,
  getFollowPresetConfig,
  getFollowPresetDampingConfig,
} from '../engine/followPresets';
import { deriveTrackingState } from '../engine/trackingState';
import {
  buildLineLayoutCache,
  createEmptyLineLayoutCache,
  getRelativeOffsetTop,
  type LineLayoutCache,
} from '../engine/lineLayoutCache';
import {
  commitDomScrollTop,
  computeDesiredScrollFromCache,
  computeDesiredScrollTarget,
  createScrollControllerState,
  markProgrammaticScroll,
  resetMonotonicFloor,
  shouldIgnoreProgrammaticScrollEvent,
  stepAutoScroll,
  stepVoiceScroll,
  syncVirtualScrollTop,
} from '../engine/scrollController';
import { WebSpeechProvider, type SpeechProvider } from '../services/speechProvider';
import { DeepgramSpeechProvider } from '../services/deepgramSpeechProvider';
import {
  AudioLevelMonitor,
  isAppleMobileBrowser,
  listAudioInputDevices,
  type AudioInputDevice,
} from '../services/audioMonitor';
import { ScreenWakeLock } from '../services/wakeLock';
import { RemoteHostSession, sanitizeRemoteCommand } from '../services/remoteSync';
import {
  createScrollTelemetryTracker,
  isTelemetryEnabled,
  recordTelemetry,
} from '../utils/telemetry';
import type {
  PrompterMode,
  SpeechResultEvent,
  SpeechStatus,
  TrackingState,
} from '../types/teleprompter';
import type {
  RemoteCommand,
  RemoteConnectionStatus,
  RemoteSyncState,
} from '../types/remote';
import { SettingsDrawer } from './SettingsDrawer';
import { RemotePairingModal } from './RemotePairingModal';
import { PrompterScriptContent } from './PrompterScriptContent';
import {
  EyeLineReadingBand,
  getPrompterThemeStyle,
  isStageBlankMarginTarget,
} from './PrompterStageChrome';

interface PrompterViewProps {
  onExit: () => void;
}

/**
 * Derive stable solid finalized subtitle + italic interim subtitle from a dual-track
 * `SpeechResultEvent`. Both WebSpeechProvider and DeepgramSpeechProvider send
 * `finalTranscript: ''` on interim-only updates while keeping finalized context inside
 * `combinedTranscript`; this helper prevents `transcript-final` from flashing empty.
 */
export function resolveDisplayTranscriptParts(
  event: SpeechResultEvent,
  prevFinal: string
): { finalText: string; interimText: string } {
  const interimText = (event.interimTranscript ?? '').trim();
  const explicitFinal = (event.finalTranscript ?? '').trim();
  if (explicitFinal) {
    return { finalText: explicitFinal, interimText };
  }

  const combined = (event.combinedTranscript ?? '').trim();
  if (combined && interimText) {
    if (combined === interimText) {
      return { finalText: prevFinal, interimText };
    }
    if (combined.endsWith(interimText)) {
      const prefix = combined
        .slice(0, combined.length - interimText.length)
        .trim();
      if (prefix) {
        return { finalText: prefix, interimText };
      }
    }
  } else if (combined && !interimText) {
    return { finalText: combined, interimText: '' };
  }

  return { finalText: prevFinal, interimText };
}

function formatClock(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = Math.floor(totalSeconds % 60);
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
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
  const [liveFinalTranscript, setLiveFinalTranscript] = useState('');
  const [liveInterimTranscript, setLiveInterimTranscript] = useState('');
  const [isAligned, setIsAligned] = useState(false);
  const [trackingState, setTrackingState] = useState<TrackingState>('waiting');
  const [missStreak, setMissStreak] = useState(0);
  const [isManualDetached, setIsManualDetached] = useState(false);
  const [appleSpeechPulsing, setAppleSpeechPulsing] = useState(false);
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
  const manualDetachedRef = useRef(false);
  const wheelSyncTimerRef = useRef<number | null>(null);
  const countdownTimerRef = useRef<number | null>(null);
  const speechProviderRef = useRef<SpeechProvider | null>(null);
  const audioMonitorRef = useRef<AudioLevelMonitor | null>(null);
  const wakeLockRef = useRef<ScreenWakeLock | null>(null);
  const remoteHostRef = useRef<RemoteHostSession | null>(null);
  const micActiveRef = useRef(false);
  const hasObservedMicSignalRef = useRef(false);
  const lastVoicePeakTsRef = useRef(0);
  const suppressedSpeechCountRef = useRef(0);
  const isNoiseGateSuppressedRef = useRef(false);
  const lastSpeechActivityTsRef = useRef(0);
  const scrollDiffPxRef = useRef(0);
  const jumpCatchUpUntilRef = useRef(0);
  const trackingStateRef = useRef<TrackingState>('waiting');
  const micLevelRef = useRef(0);
  const vuBarRefs = useRef<Array<HTMLDivElement | null>>([]);
  const scrollStateRef = useRef(createScrollControllerState(0));
  const lineCacheRef = useRef<LineLayoutCache>(createEmptyLineLayoutCache());
  const dualTrackStateRef = useRef(createDualTrackTranscriptState());
  const allowBackwardScrollRef = useRef(false);
  const manualScrollPendingRef = useRef(false);
  const programmaticScrollTsRef = useRef(0);
  const lastProgrammaticScrollTopRef = useRef(0);
  const isTouchScrollingRef = useRef(false);
  const touchStartYRef = useRef<number | null>(null);
  const touchStartXRef = useRef<number | null>(null);
  const touchMovedRef = useRef(false);
  const lastEdgeToggleTsRef = useRef(0);
  const lastBlankTapRef = useRef<{ ts: number; x: number; y: number } | null>(null);
  const explicitVoiceScrollRef = useRef(false);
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
  const isAlignedRef = useRef(isAligned);
  isAlignedRef.current = isAligned;
  const remoteConnectedCountRef = useRef(remoteConnectedCount);
  remoteConnectedCountRef.current = remoteConnectedCount;
  const countdownRef = useRef<number | null>(countdownRemaining);
  countdownRef.current = countdownRemaining;

  const useExclusiveAppleSpeechUI =
    isAppleMobileBrowser() && settings.speechEngine === 'browser';

  const setMissStreakSynced = useCallback((nextMisses: number) => {
    consecutiveMissesRef.current = nextMisses;
    setMissStreak((prev) => (prev === nextMisses ? prev : nextMisses));
  }, []);

  const setManualDetachedSynced = useCallback((detached: boolean) => {
    manualDetachedRef.current = detached;
    setIsManualDetached((prev) => (prev === detached ? prev : detached));
  }, []);

  const clearLiveTranscriptState = useCallback(() => {
    setLiveTranscript('');
    setLiveFinalTranscript('');
    setLiveInterimTranscript('');
  }, []);

  // Derive discrete 4-state indicator and only trigger React state update when transitioning
  const syncTrackingState = useCallback((now = performance.now()) => {
    const s = settingsRef.current;
    const presetCfg = getFollowPresetConfig(s.followPreset);
    const linePx = s.fontSize * s.lineHeight;
    const silenceMs =
      isRunningRef.current && lastSpeechActivityTsRef.current > 0
        ? Math.max(0, now - lastSpeechActivityTsRef.current)
        : 0;

    const next = deriveTrackingState({
      mode: modeRef.current,
      isRunning: isRunningRef.current,
      speechStatus: speechStatusRef.current,
      isCountingDown: countdownRef.current !== null,
      silenceElapsedMs: silenceMs,
      waitingAfterMs: presetCfg.waitingAfterMs,
      isNoiseGateSuppressed: isNoiseGateSuppressedRef.current,
      scrollDiffPx: scrollDiffPxRef.current,
      lineHeightPx: linePx,
      isJumpCatchingUp: now < jumpCatchUpUntilRef.current,
    });

    if (next !== trackingStateRef.current) {
      trackingStateRef.current = next;
      setTrackingState(next);
    }
  }, []);

  useEffect(() => {
    syncTrackingState();
  }, [
    mode,
    isRunning,
    speechStatus,
    countdownRemaining,
    settings.followPreset,
    syncTrackingState,
  ]);

  const refreshDevices = useCallback(async () => {
    const devices = await listAudioInputDevices();
    setAudioDevices(devices);
  }, []);

  // Imperatively update VU meter bars via DOM refs to avoid 60fps React re-renders
  const updateVuMeterDom = useCallback((level: number) => {
    micLevelRef.current = level;
    const bars = vuBarRefs.current;
    for (let idx = 0; idx < 10; idx++) {
      const bar = bars[idx];
      if (!bar) continue;
      const threshold = (idx + 1) / 10;
      const lit = level >= threshold * 0.85;
      const activeColor =
        idx >= 8 ? '#fb7185' : idx >= 6 ? '#fbbf24' : '#34d399';
      bar.style.backgroundColor = lit ? activeColor : 'rgba(255, 255, 255, 0.1)';
    }
  }, []);

  // Keep VU bar DOM styles synced when footer mounts/unmounts (cleanMode) or mode switches
  useEffect(() => {
    if (!cleanMode && mode === 'voice' && !useExclusiveAppleSpeechUI) {
      updateVuMeterDom(micLevelRef.current);
    }
  }, [cleanMode, mode, useExclusiveAppleSpeechUI, updateVuMeterDom]);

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
      speechStatusRef.current = 'unsupported';
      setSpeechStatus('unsupported');
      setStatusMessage(
        '此瀏覽器不支援原生語音辨識，建議使用 Chrome / Edge，或於設定切至「Deepgram 雲端」／「定速捲動」。'
      );
    } else {
      speechStatusRef.current = 'idle';
      setSpeechStatus('idle');
      setStatusMessage('');
    }

    if (isRunningRef.current && modeRef.current === 'voice') {
      audioMonitorRef.current?.stop();
      updateVuMeterDom(0);
      setAppleSpeechPulsing(false);
      isRunningRef.current = false;
      setIsRunning(false);
    }
    syncTrackingState();
  }, [
    settings.speechEngine,
    settings.deepgramApiKey,
    settings.selectedMicId,
    updateVuMeterDom,
    syncTrackingState,
  ]);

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

  // Rebuild visual line layout cache when script, typography, layout, or container size changes
  const rebuildLineCache = useCallback(() => {
    const container = scrollRef.current;
    const linePx = settingsRef.current.fontSize * settingsRef.current.lineHeight;
    lineCacheRef.current = buildLineLayoutCache(
      parsedRef.current.speakableTokens,
      segRefs.current,
      container,
      linePx
    );
    resetMonotonicFloor(scrollStateRef.current, 0);
    allowBackwardScrollRef.current = true;
  }, []);

  useLayoutEffect(() => {
    rebuildLineCache();
  }, [
    parsed,
    settings.fontSize,
    settings.lineHeight,
    settings.contentWidth,
    settings.guideLinePosition,
    settings.mirrorHorizontal,
    settings.mirrorVertical,
    rebuildLineCache,
  ]);

  useEffect(() => {
    resetDualTrackTranscriptState(dualTrackStateRef.current);
  }, [parsed]);

  useEffect(() => {
    resetMonotonicFloor(scrollStateRef.current, 0);
    allowBackwardScrollRef.current = true;
  }, [settings.scrollLeadLines, settings.followPreset]);

  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;

    let cancelled = false;
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        if (!cancelled) {
          rebuildLineCache();
        }
      });
      observer.observe(container);
      const contentEl = container.firstElementChild;
      if (contentEl) {
        observer.observe(contentEl);
      }
    }

    if (typeof document !== 'undefined' && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!cancelled) {
          rebuildLineCache();
        }
      });
    }

    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [parsed, rebuildLineCache]);

  const computeDesiredVoiceScrollNow = useCallback((): number | null => {
    const container = scrollRef.current;
    const tokens = parsedRef.current.speakableTokens;
    if (!container || tokens.length === 0) return null;

    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    const guidePx =
      container.clientHeight * (settingsRef.current.guideLinePosition / 100);
    const linePx = settingsRef.current.fontSize * settingsRef.current.lineHeight;

    if (lineCacheRef.current.lines.length === 0 && segRefs.current.size > 0) {
      lineCacheRef.current = buildLineLayoutCache(
        tokens,
        segRefs.current,
        container,
        linePx
      );
    }

    const cached = computeDesiredScrollFromCache({
      cache: lineCacheRef.current,
      cursor: cursorRef.current,
      guideLinePx: guidePx,
      lineHeightPx: linePx,
      scrollLeadLines: settingsRef.current.scrollLeadLines,
      maxScrollTop: maxScroll,
    });
    if (cached !== null) return cached;

    const targetIdx = Math.min(cursorRef.current, tokens.length - 1);
    const segId = tokens[targetIdx]?.segmentId;
    const el = segId ? segRefs.current.get(segId) : undefined;
    if (!el) return null;
    return computeDesiredScrollTarget({
      elementTop: getRelativeOffsetTop(el, container),
      elementHeight: el.offsetHeight,
      guideLinePx: guidePx,
      lineHeightPx: linePx,
      scrollLeadLines: settingsRef.current.scrollLeadLines,
      maxScrollTop: maxScroll,
    });
  }, []);

  // Core voice alignment handler (shared by Web Speech API, Deepgram & Simulator)
  const processSpokenText = useCallback(
    (
      spokenText: string,
      receivedAt?: number,
      source: 'asr' | 'simulator' = 'asr',
      speechEvent?: SpeechResultEvent
    ) => {
      const nowEntry = receivedAt ?? performance.now();
      lastSpeechActivityTsRef.current = nowEntry;
      isNoiseGateSuppressedRef.current = false;

      const telemetryOn = isTelemetryEnabled();
      const tResult = telemetryOn ? nowEntry : 0;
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
      if (speechEvent) {
        setLiveFinalTranscript((prev) =>
          resolveDisplayTranscriptParts(speechEvent, prev).finalText
        );
        setLiveInterimTranscript((speechEvent.interimTranscript ?? '').trim());
      } else {
        setLiveFinalTranscript(spokenText);
        setLiveInterimTranscript('');
      }

      const prevCursor = cursorRef.current;
      const extraLookahead = computeExtraLookahead(consecutiveMissesRef.current);
      const result = speechEvent
        ? alignDualTrackTranscript(
            parsed.speakableTokens,
            prevCursor,
            speechEvent,
            settingsRef.current.sensitivity,
            extraLookahead,
            dualTrackStateRef.current,
            { consecutiveMisses: consecutiveMissesRef.current }
          )
        : alignSpokenText(
            parsed.speakableTokens,
            prevCursor,
            spokenText,
            settingsRef.current.sensitivity,
            extraLookahead,
            { consecutiveMisses: consecutiveMissesRef.current }
          );

      const hasCursorMoved = result.matched && result.newCursor !== prevCursor;
      const nextMisses = nextConsecutiveMisses(
        consecutiveMissesRef.current,
        prevCursor,
        result
      );
      setMissStreakSynced(nextMisses);

      if (hasCursorMoved) {
        if (result.newCursor < prevCursor) {
          // Confirmed high-confidence rewind: release monotonic anti-jitter floor immediately
          resetMonotonicFloor(scrollStateRef.current, 0);
          allowBackwardScrollRef.current = true;
        }
        if (Math.abs(result.newCursor - prevCursor) >= 8) {
          jumpCatchUpUntilRef.current = performance.now() + 750;
        }
        cursorRef.current = result.newCursor;
        setCursor(result.newCursor);
        setIsAligned(true);
        if (!manualDetachedRef.current) {
          explicitVoiceScrollRef.current = true;
        }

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
        // Stagnant delta === 0 or miss: keep expanding lookahead instead of deadlocking
        setIsAligned(result.matched && consecutiveMissesRef.current <= 1);
        if (telemetryOn) {
          recordTelemetry({
            type: 'cursor_update',
            role: 'host',
            t_result: tResult,
            cursor: cursorRef.current,
            scrollTop: scrollRef.current?.scrollTop ?? 0,
            missStreak: consecutiveMissesRef.current,
            matched: result.matched,
            source,
            mode: modeRef.current,
          });
        }
      }

      syncTrackingState();
    },
    [parsed.speakableTokens, setMissStreakSynced, syncTrackingState]
  );

  // Start / Stop voice & audio monitoring (preserving all 7 v8 iPad audio guardrails)
  const startVoiceTracking = useCallback(async () => {
    const speech = speechProviderRef.current;
    const audio = audioMonitorRef.current;
    if (!speech || !audio) return;

    const nowStart = performance.now();
    setStatusMessage('');
    isRunningRef.current = true;
    setIsRunning(true);
    setMissStreakSynced(0);
    paceSamplesRef.current = [{ ts: nowStart, cursor: cursorRef.current }];
    setLiveWpm(null);
    hasObservedMicSignalRef.current = false;
    lastVoicePeakTsRef.current = nowStart;
    lastSpeechActivityTsRef.current = nowStart;
    suppressedSpeechCountRef.current = 0;
    isNoiseGateSuppressedRef.current = false;
    resetDualTrackTranscriptState(dualTrackStateRef.current);
    syncTrackingState(nowStart);

    const useExclusiveAppleSpeech =
      isAppleMobileBrowser() && settingsRef.current.speechEngine === 'browser';

    speech.start(settingsRef.current.language, {
      onResult: (evt) => {
        // Ignore results while 3-2-1 countdown is still active
        if (countdownRef.current !== null) return;
        if (modeRef.current === 'voice' && isRunningRef.current) {
          const tNow = performance.now();
          const tResult = isTelemetryEnabled() ? tNow : undefined;

          // Honest single-dot recognition feedback pulse on iPadOS/iOS Safari (no fake 10-bar VU!)
          if (useExclusiveAppleSpeech) {
            setAppleSpeechPulsing(true);
            if (speechPulseTimerRef.current !== null) {
              window.clearTimeout(speechPulseTimerRef.current);
            }
            speechPulseTimerRef.current = window.setTimeout(() => {
              setAppleSpeechPulsing(false);
            }, 300);
          }

          // Ambient noise gate: ONLY suppress if explicitly enabled (> 0), mic monitor matches speech input,
          // and guard against permanently swallowing soft/continuous ASR results.
          const gate = settingsRef.current.micNoiseGate;
          const isBrowserMicMismatch =
            settingsRef.current.speechEngine === 'browser' &&
            settingsRef.current.selectedMicId !== '';
          if (
            !useExclusiveAppleSpeech &&
            !isBrowserMicMismatch &&
            gate > 0 &&
            micActiveRef.current &&
            hasObservedMicSignalRef.current &&
            tNow - lastVoicePeakTsRef.current > 1400
          ) {
            const hasStrongFinal =
              evt.isFinal && evt.finalTranscript.trim().length >= 2;
            if (!hasStrongFinal && suppressedSpeechCountRef.current < 2) {
              suppressedSpeechCountRef.current += 1;
              isNoiseGateSuppressedRef.current = true;
              syncTrackingState(tNow);
              return;
            }
            // Safeguard: continuous ASR results or finalized speech bypasses prolonged gate lock
            suppressedSpeechCountRef.current = 0;
            isNoiseGateSuppressedRef.current = false;
          } else {
            suppressedSpeechCountRef.current = 0;
            isNoiseGateSuppressedRef.current = false;
          }
          processSpokenText(evt.combinedTranscript, tResult ?? tNow, 'asr', evt);
        }
      },
      onStatusChange: (status, message) => {
        speechStatusRef.current = status;
        setSpeechStatus(status);
        setStatusMessage(message ?? '');
        if (status === 'error' || status === 'unsupported') {
          isRunningRef.current = false;
          setIsRunning(false);
          micActiveRef.current = false;
          audio.stop();
          updateVuMeterDom(0);
          setAppleSpeechPulsing(false);
        }
        syncTrackingState();
      },
    });

    // On iPadOS/iOS Safari using native Web Speech API, avoid opening a competing getUserMedia stream
    // that conflicts with iOS AVAudioSession on repeated start/stop toggles.
    if (useExclusiveAppleSpeech) {
      micActiveRef.current = false;
      return;
    }

    const ok = await audio.start(
      (level) => {
        updateVuMeterDom(level);
        if (level > 0.005) {
          hasObservedMicSignalRef.current = true;
        }
        if (level >= settingsRef.current.micNoiseGate) {
          lastVoicePeakTsRef.current = performance.now();
          suppressedSpeechCountRef.current = 0;
          if (isNoiseGateSuppressedRef.current) {
            isNoiseGateSuppressedRef.current = false;
            syncTrackingState();
          }
        }
      },
      settingsRef.current.selectedMicId || undefined
    );
    micActiveRef.current = ok;
    if (ok) {
      refreshDevices();
    }
  }, [
    processSpokenText,
    refreshDevices,
    setMissStreakSynced,
    syncTrackingState,
    updateVuMeterDom,
  ]);

  const stopVoiceTracking = useCallback(() => {
    speechProviderRef.current?.stop();
    audioMonitorRef.current?.stop();
    micActiveRef.current = false;
    hasObservedMicSignalRef.current = false;
    suppressedSpeechCountRef.current = 0;
    isNoiseGateSuppressedRef.current = false;
    scrollDiffPxRef.current = 0;
    jumpCatchUpUntilRef.current = 0;
    updateVuMeterDom(0);
    setAppleSpeechPulsing(false);
    isRunningRef.current = false;
    setIsRunning(false);
    speechStatusRef.current = 'idle';
    setSpeechStatus('idle');
    setStatusMessage('');
    setMissStreakSynced(0);
    paceSamplesRef.current = [];
    setLiveWpm(null);
    resetDualTrackTranscriptState(dualTrackStateRef.current);
    syncTrackingState();
  }, [setMissStreakSynced, syncTrackingState, updateVuMeterDom]);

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
    const now = performance.now();
    lastSpeechActivityTsRef.current = now;
    if (modeRef.current === 'voice') {
      if (isRunningRef.current) {
        // Already primed during countdown on iOS/iPadOS — just flush pre-countdown buffer
        speechProviderRef.current?.clearBufferOnly?.();
        resetDualTrackTranscriptState(dualTrackStateRef.current);
        paceSamplesRef.current = [{ ts: now, cursor: cursorRef.current }];
        syncTrackingState(now);
      } else {
        void startVoiceTracking();
      }
    } else if (modeRef.current === 'auto') {
      isRunningRef.current = true;
      setIsRunning(true);
      syncTrackingState(now);
    }
  }, [cancelCountdown, startVoiceTracking, syncTrackingState]);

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
        syncTrackingState();
      } else {
        startWithOptionalCountdown();
      }
    }
  }, [
    startPlaybackImmediately,
    startWithOptionalCountdown,
    stopVoiceTracking,
    syncTrackingState,
  ]);

  const handleModeChange = useCallback(
    (nextMode: PrompterMode) => {
      if (nextMode === modeRef.current) return;
      cancelCountdown();
      if (wheelSyncTimerRef.current !== null) {
        window.clearTimeout(wheelSyncTimerRef.current);
        wheelSyncTimerRef.current = null;
      }
      manualScrollPendingRef.current = false;
      setManualDetachedSynced(false);
      // Stop active voice session when leaving voice mode
      if (modeRef.current === 'voice' && isRunningRef.current) {
        stopVoiceTracking();
      } else {
        isRunningRef.current = false;
        setIsRunning(false);
      }
      resetMonotonicFloor(scrollStateRef.current, 0);
      allowBackwardScrollRef.current = true;
      modeRef.current = nextMode;
      setMode(nextMode);
      syncTrackingState();
    },
    [cancelCountdown, setManualDetachedSynced, stopVoiceTracking, syncTrackingState]
  );

  // Immediately clear manual scroll override, reset monotonic floor, mark programmatic scroll, and glide back to cursor
  const handleReturnToCursor = useCallback(() => {
    if (wheelSyncTimerRef.current !== null) {
      window.clearTimeout(wheelSyncTimerRef.current);
      wheelSyncTimerRef.current = null;
    }
    setManualDetachedSynced(false);
    manualScrollPendingRef.current = false;
    isTouchScrollingRef.current = false;
    manualScrollUntilRef.current = 0;
    explicitVoiceScrollRef.current = true;
    allowBackwardScrollRef.current = true;
    resetMonotonicFloor(scrollStateRef.current, 0);

    if (scrollRef.current) {
      const currentTop = scrollRef.current.scrollTop;
      syncVirtualScrollTop(scrollStateRef.current, currentTop);
      resetMonotonicFloor(scrollStateRef.current, 0);
      const guard = {
        programmaticScrollTs: programmaticScrollTsRef.current,
        lastProgrammaticScrollTop: lastProgrammaticScrollTopRef.current,
        manualScrollPending: manualScrollPendingRef.current,
        isTouchScrolling: isTouchScrollingRef.current,
      };
      markProgrammaticScroll(guard, currentTop, performance.now());
      programmaticScrollTsRef.current = guard.programmaticScrollTs;
      lastProgrammaticScrollTopRef.current = guard.lastProgrammaticScrollTop;
      manualScrollPendingRef.current = guard.manualScrollPending;
      isTouchScrollingRef.current = guard.isTouchScrolling;
    }
  }, [setManualDetachedSynced]);

  const jumpToToken = useCallback(
    (tokenIndex: number) => {
      if (wheelSyncTimerRef.current !== null) {
        window.clearTimeout(wheelSyncTimerRef.current);
        wheelSyncTimerRef.current = null;
      }
      setManualDetachedSynced(false);
      manualScrollPendingRef.current = false;
      isTouchScrollingRef.current = false;
      const clamped = Math.max(0, Math.min(parsed.speakableTokens.length, tokenIndex));
      if (Math.abs(clamped - cursorRef.current) >= 8 && isRunningRef.current) {
        jumpCatchUpUntilRef.current = performance.now() + 750;
      }
      cursorRef.current = clamped;
      setCursor(clamped);
      setMissStreakSynced(0);
      manualScrollUntilRef.current = 0;
      explicitVoiceScrollRef.current = true;
      allowBackwardScrollRef.current = true;
      resetDualTrackTranscriptState(dualTrackStateRef.current);
      if (scrollRef.current) {
        const currentTop = scrollRef.current.scrollTop;
        syncVirtualScrollTop(scrollStateRef.current, currentTop);
        const guard = {
          programmaticScrollTs: programmaticScrollTsRef.current,
          lastProgrammaticScrollTop: lastProgrammaticScrollTopRef.current,
          manualScrollPending: manualScrollPendingRef.current,
          isTouchScrolling: isTouchScrollingRef.current,
        };
        markProgrammaticScroll(guard, currentTop, performance.now());
        programmaticScrollTsRef.current = guard.programmaticScrollTs;
        lastProgrammaticScrollTopRef.current = guard.lastProgrammaticScrollTop;
        manualScrollPendingRef.current = guard.manualScrollPending;
        isTouchScrollingRef.current = guard.isTouchScrolling;
      } else {
        resetMonotonicFloor(scrollStateRef.current, 0);
      }
      clearLiveTranscriptState();
      setIsAligned(false);
      setSimInput('');
      lastSpeechActivityTsRef.current = performance.now();
      paceSamplesRef.current = [{ ts: performance.now(), cursor: cursorRef.current }];
      setLiveWpm(null);
      syncTrackingState();

      // Flush stale ASR transcript buffer & restart recognizer cleanly so
      // clicking backwards/forwards immediately resumes voice following here.
      if (modeRef.current === 'voice' && isRunningRef.current) {
        speechProviderRef.current?.resetContext();
      }
    },
    [
      clearLiveTranscriptState,
      parsed.speakableTokens.length,
      setManualDetachedSynced,
      setMissStreakSynced,
      syncTrackingState,
    ]
  );

  const handleReset = useCallback(() => {
    cancelCountdown();
    if (wheelSyncTimerRef.current !== null) {
      window.clearTimeout(wheelSyncTimerRef.current);
      wheelSyncTimerRef.current = null;
    }
    setManualDetachedSynced(false);
    manualScrollPendingRef.current = false;
    isTouchScrollingRef.current = false;
    manualScrollUntilRef.current = 0;
    explicitVoiceScrollRef.current = false;
    allowBackwardScrollRef.current = true;
    scrollDiffPxRef.current = 0;
    jumpCatchUpUntilRef.current = 0;
    cursorRef.current = 0;
    setCursor(0);
    setMissStreakSynced(0);
    resetDualTrackTranscriptState(dualTrackStateRef.current);
    setElapsedSec(0);
    clearLiveTranscriptState();
    setIsAligned(false);
    setSimInput('');
    lastSpeechActivityTsRef.current = performance.now();
    paceSamplesRef.current = [{ ts: performance.now(), cursor: 0 }];
    setLiveWpm(null);

    // When running in voice mode, align directly to desiredScroll(0) in one step
    // to eliminate a 1-frame transition jump at 0px; when paused, cleanly reset to 0px.
    let resetTargetScroll = 0;
    const container = scrollRef.current;
    if (container && modeRef.current === 'voice' && isRunningRef.current) {
      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      const guidePx =
        container.clientHeight * (settingsRef.current.guideLinePosition / 100);
      const linePx = settingsRef.current.fontSize * settingsRef.current.lineHeight;
      if (lineCacheRef.current.lines.length === 0 && segRefs.current.size > 0) {
        lineCacheRef.current = buildLineLayoutCache(
          parsedRef.current.speakableTokens,
          segRefs.current,
          container,
          linePx
        );
      }
      const desiredZero = computeDesiredScrollFromCache({
        cache: lineCacheRef.current,
        cursor: 0,
        guideLinePx: guidePx,
        lineHeightPx: linePx,
        scrollLeadLines: settingsRef.current.scrollLeadLines,
        maxScrollTop: maxScroll,
      });
      if (desiredZero !== null) {
        resetTargetScroll = desiredZero;
      }
    }

    // Directly align scrollTop & accumulator without smooth-scroll animation competing against rAF
    resetMonotonicFloor(scrollStateRef.current, resetTargetScroll);
    syncVirtualScrollTop(scrollStateRef.current, resetTargetScroll);
    if (container) {
      container.scrollTop = resetTargetScroll;
      const committedTop = container.scrollTop;
      const guard = {
        programmaticScrollTs: programmaticScrollTsRef.current,
        lastProgrammaticScrollTop: lastProgrammaticScrollTopRef.current,
        manualScrollPending: manualScrollPendingRef.current,
        isTouchScrolling: isTouchScrollingRef.current,
      };
      markProgrammaticScroll(guard, committedTop, performance.now());
      programmaticScrollTsRef.current = guard.programmaticScrollTs;
      lastProgrammaticScrollTopRef.current = guard.lastProgrammaticScrollTop;
      manualScrollPendingRef.current = guard.manualScrollPending;
      isTouchScrollingRef.current = guard.isTouchScrolling;
      commitDomScrollTop(scrollStateRef.current, committedTop);
    }

    syncTrackingState();

    if (modeRef.current === 'voice' && isRunningRef.current) {
      speechProviderRef.current?.resetContext();
    }
  }, [
    cancelCountdown,
    clearLiveTranscriptState,
    setManualDetachedSynced,
    setMissStreakSynced,
    syncTrackingState,
  ]);

  const jumpRelativeChapter = useCallback(
    (direction: -1 | 1) => {
      const chapters = parsedRef.current.chapters;
      if (chapters.length === 0) return;
      const cur = cursorRef.current;
      if (direction === 1) {
        const next = chapters.find((ch) => ch.targetTokenIndex > cur + 2);
        if (next) jumpToToken(next.targetTokenIndex);
      } else {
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

  // Build snapshot of state for Phone Remote & Multi-iPad Mirror Display sync (v8 backward-compatible)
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
      isAligned: isAlignedRef.current,
      followPreset: s.followPreset,
      trackingState: trackingStateRef.current,
    };
  }, []);

  const computeCurrentScrollRatio = useCallback((): number => {
    const container = scrollRef.current;
    if (!container) return 0;
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    return maxScroll > 0 ? Math.max(0, Math.min(1, container.scrollTop / maxScroll)) : 0;
  }, []);

  const handleRemoteCommandRef = useRef<(cmd: RemoteCommand) => void>(() => {});
  handleRemoteCommandRef.current = (rawCmd: RemoteCommand) => {
    const cmd = sanitizeRemoteCommand(rawCmd);
    if (!cmd) return;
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

  // 1. Broadcast full snapshot ONLY when script content/title or visual/preset settings change
  useEffect(() => {
    if (!remoteHostRef.current || remoteConnectedCountRef.current === 0) return;
    remoteHostRef.current.broadcastState(buildRemoteState());
  }, [
    activeDoc?.title,
    activeDoc?.content,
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
    settings.followPreset,
    buildRemoteState,
  ]);

  // 2. Broadcast ultra-lightweight (<120 B) cursor-tick deltas during voice following & trackingState changes
  useEffect(() => {
    if (!remoteHostRef.current || remoteConnectedCountRef.current === 0) return;
    remoteHostRef.current.broadcastCursorTick(
      {
        cursor,
        ratio: computeCurrentScrollRatio(),
        sec: elapsedSec,
        aligned: isAligned,
        running: isRunning,
        mode,
        trackingState,
      },
      buildRemoteState
    );
  }, [
    cursor,
    mode,
    isRunning,
    isAligned,
    elapsedSec,
    trackingState,
    computeCurrentScrollRatio,
    buildRemoteState,
  ]);

  // 3. Throttled (~250ms) lightweight live transcript & speech status updates (no full script content)
  useEffect(() => {
    if (!remoteHostRef.current || remoteConnectedCountRef.current === 0) return;
    remoteHostRef.current.broadcastTranscriptTick(liveTranscript, speechStatus);
  }, [liveTranscript, speechStatus]);

  const toggleFullscreen = useCallback(async () => {
    if (!document.fullscreenElement) {
      await rootRef.current?.requestFullscreen?.().catch(() => {});
    } else {
      await document.exitFullscreen?.().catch(() => {});
    }
  }, []);

  // Settle manual wheel/touch momentum without overwriting the recognized voice cursor
  const scheduleManualScrollSettle = useCallback(
    (delayMs = 300) => {
      if (wheelSyncTimerRef.current !== null) {
        window.clearTimeout(wheelSyncTimerRef.current);
      }
      wheelSyncTimerRef.current = window.setTimeout(() => {
        wheelSyncTimerRef.current = null;
        manualScrollPendingRef.current = false;
        const container = scrollRef.current;
        if (container) {
          syncVirtualScrollTop(scrollStateRef.current, container.scrollTop);
          if (modeRef.current === 'voice' && manualDetachedRef.current) {
            const desired = computeDesiredVoiceScrollNow();
            if (desired !== null && Math.abs(container.scrollTop - desired) <= 10) {
              setManualDetachedSynced(false);
            }
          }
        }
      }, delayMs);
    },
    [computeDesiredVoiceScrollNow, setManualDetachedSynced]
  );

  const handleWheel = useCallback(() => {
    manualScrollPendingRef.current = true;
    manualScrollUntilRef.current = performance.now() + 1200;
    explicitVoiceScrollRef.current = false;
    if (modeRef.current === 'voice') {
      setManualDetachedSynced(true);
    }
    if (scrollRef.current) {
      syncVirtualScrollTop(scrollStateRef.current, scrollRef.current.scrollTop);
    }
    scheduleManualScrollSettle(280);
  }, [scheduleManualScrollSettle, setManualDetachedSynced]);

  const handleTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 1) {
      isTouchScrollingRef.current = true;
      touchMovedRef.current = false;
      touchStartYRef.current = e.touches[0].clientY;
      touchStartXRef.current = e.touches[0].clientX;
      if (scrollRef.current) {
        syncVirtualScrollTop(scrollStateRef.current, scrollRef.current.scrollTop);
      }
    } else {
      isTouchScrollingRef.current = false;
      lastBlankTapRef.current = null;
    }
  }, []);

  const handleTouchMove = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (e.touches.length === 1) {
        isTouchScrollingRef.current = true;
        const movedY =
          touchStartYRef.current !== null
            ? Math.abs(e.touches[0].clientY - touchStartYRef.current)
            : 0;
        const movedX =
          touchStartXRef.current !== null
            ? Math.abs(e.touches[0].clientX - touchStartXRef.current)
            : 0;
        if (movedY > 4 || movedX > 6) {
          touchMovedRef.current = true;
          manualScrollPendingRef.current = true;
          if (modeRef.current === 'voice' && movedY > 4) {
            setManualDetachedSynced(true);
          }
        }
        manualScrollUntilRef.current = performance.now() + 1200;
        explicitVoiceScrollRef.current = false;
        if (wheelSyncTimerRef.current !== null) {
          window.clearTimeout(wheelSyncTimerRef.current);
          wheelSyncTimerRef.current = null;
        }
        if (scrollRef.current) {
          syncVirtualScrollTop(scrollStateRef.current, scrollRef.current.scrollTop);
        }
      }
    },
    [setManualDetachedSynced]
  );

  const handleTouchEnd = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (e.touches.length === 0) {
        const hadMoved = touchMovedRef.current;
        const tapX = touchStartXRef.current;
        const tapY = touchStartYRef.current;
        isTouchScrollingRef.current = false;
        touchStartYRef.current = null;
        touchStartXRef.current = null;
        touchMovedRef.current = false;

        if (scrollRef.current) {
          syncVirtualScrollTop(scrollStateRef.current, scrollRef.current.scrollTop);
        }

        if (hadMoved) {
          lastBlankTapRef.current = null;
          manualScrollPendingRef.current = true;
          manualScrollUntilRef.current = performance.now() + 1200;
          scheduleManualScrollSettle(300);
        } else {
          manualScrollPendingRef.current = false;
          // Touch double-tap on outer blank margin toggles cleanMode without interfering with single-tap jumpToToken
          if (
            tapX !== null &&
            tapY !== null &&
            isStageBlankMarginTarget(e.target)
          ) {
            const now = performance.now();
            const prev = lastBlankTapRef.current;
            if (
              prev &&
              now - prev.ts <= 320 &&
              Math.hypot(tapX - prev.x, tapY - prev.y) <= 28 &&
              now - lastEdgeToggleTsRef.current >= 350
            ) {
              lastEdgeToggleTsRef.current = now;
              lastBlankTapRef.current = null;
              setCleanMode((v) => !v);
            } else {
              lastBlankTapRef.current = { ts: now, x: tapX, y: tapY };
            }
          } else {
            lastBlankTapRef.current = null;
          }
        }
      }
    },
    [scheduleManualScrollSettle]
  );

  const handleStageDoubleClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (!isStageBlankMarginTarget(e.target)) return;
    const now = performance.now();
    if (now - lastEdgeToggleTsRef.current < 350) return;
    lastEdgeToggleTsRef.current = now;
    setCleanMode((v) => !v);
  }, []);

  // Debounce inertial momentum scrolling (especially iPadOS 600-1200ms flick glide)
  const handleContainerScroll = useCallback(() => {
    const container = scrollRef.current;
    if (!container) return;
    const now = performance.now();
    const currentTop = container.scrollTop;

    // Ignore scroll events emitted by our own rAF, jumpToToken, handleReturnToCursor, or handleReset writes
    const isProgrammatic = shouldIgnoreProgrammaticScrollEvent(
      {
        programmaticScrollTs: programmaticScrollTsRef.current,
        lastProgrammaticScrollTop: lastProgrammaticScrollTopRef.current,
        manualScrollPending: manualScrollPendingRef.current,
        isTouchScrolling: isTouchScrollingRef.current,
      },
      currentTop,
      now
    );
    if (isProgrammatic) {
      return;
    }

    if (isTouchScrollingRef.current) {
      syncVirtualScrollTop(scrollStateRef.current, currentTop);
      return;
    }

    if (manualScrollPendingRef.current) {
      manualScrollUntilRef.current = now + 900;
      explicitVoiceScrollRef.current = false;
      if (modeRef.current === 'voice') {
        setManualDetachedSynced(true);
      }
      syncVirtualScrollTop(scrollStateRef.current, currentTop);
      scheduleManualScrollSettle(300);
      return;
    }

    // External user scroll (e.g. desktop scrollbar drag or direct scrollTop gesture)
    if (Math.abs(currentTop - lastProgrammaticScrollTopRef.current) > 2) {
      manualScrollPendingRef.current = true;
      manualScrollUntilRef.current = now + 900;
      explicitVoiceScrollRef.current = false;
      if (modeRef.current === 'voice') {
        setManualDetachedSynced(true);
      }
      syncVirtualScrollTop(scrollStateRef.current, currentTop);
      scheduleManualScrollSettle(300);
    }
  }, [scheduleManualScrollSettle, setManualDetachedSynced]);

  // 60fps/120fps smooth scroll engine (line cache + intra-line interpolation + monotonic anti-jitter + preset adaptive damping)
  useEffect(() => {
    let rafId = 0;
    let lastTs = performance.now();
    const scrollTracker = createScrollTelemetryTracker('host');
    if (scrollRef.current) {
      syncVirtualScrollTop(scrollStateRef.current, scrollRef.current.scrollTop);
      lastProgrammaticScrollTopRef.current = scrollRef.current.scrollTop;
    }

    const frame = (now: number) => {
      const dt = Math.min(0.08, (now - lastTs) / 1000);
      lastTs = now;

      const container = scrollRef.current;
      if (container) {
        const currentMode = modeRef.current;
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        const manualOverrideActive =
          manualDetachedRef.current ||
          isTouchScrollingRef.current ||
          manualScrollPendingRef.current ||
          now <= manualScrollUntilRef.current;
        const shouldVoiceFollow =
          (isRunningRef.current || explicitVoiceScrollRef.current) &&
          !manualOverrideActive;

        if (currentMode === 'voice' && shouldVoiceFollow) {
          const tokens = parsed.speakableTokens;
          if (tokens.length > 0) {
            const guidePx =
              container.clientHeight * (settingsRef.current.guideLinePosition / 100);
            const linePx = settingsRef.current.fontSize * settingsRef.current.lineHeight;

            if (lineCacheRef.current.lines.length === 0 && segRefs.current.size > 0) {
              lineCacheRef.current = buildLineLayoutCache(
                tokens,
                segRefs.current,
                container,
                linePx
              );
            }

            let desiredScroll = computeDesiredScrollFromCache({
              cache: lineCacheRef.current,
              cursor: cursorRef.current,
              guideLinePx: guidePx,
              lineHeightPx: linePx,
              scrollLeadLines: settingsRef.current.scrollLeadLines,
              maxScrollTop: maxScroll,
            });

            if (desiredScroll === null) {
              const targetIdx = Math.min(cursorRef.current, tokens.length - 1);
              const segId = tokens[targetIdx]?.segmentId;
              const el = segId ? segRefs.current.get(segId) : undefined;
              if (el) {
                const elTop = getRelativeOffsetTop(el, container);
                desiredScroll = computeDesiredScrollTarget({
                  elementTop: elTop,
                  elementHeight: el.offsetHeight,
                  guideLinePx: guidePx,
                  lineHeightPx: linePx,
                  scrollLeadLines: settingsRef.current.scrollLeadLines,
                  maxScrollTop: maxScroll,
                });
              }
            }

            if (desiredScroll !== null) {
              const prevScrollTop = container.scrollTop;
              const allowBackward = allowBackwardScrollRef.current;
              const dampingConfig = getFollowPresetDampingConfig(
                settingsRef.current.followPreset
              );
              const step = stepVoiceScroll(scrollStateRef.current, {
                desiredScroll,
                actualScrollTop: prevScrollTop,
                maxScrollTop: maxScroll,
                dt,
                lineHeightPx: linePx,
                config: dampingConfig,
                monotonicGuard: {
                  enabled: true,
                  allowBackward,
                },
              });
              scrollDiffPxRef.current = step.settled ? 0 : step.diff;
              if (allowBackward) {
                allowBackwardScrollRef.current = false;
              }
              if (step.moved) {
                container.scrollTop = step.nextScrollTop;
                programmaticScrollTsRef.current = now;
                lastProgrammaticScrollTopRef.current = container.scrollTop;
                commitDomScrollTop(scrollStateRef.current, container.scrollTop);
              }
              if (step.settled && !isRunningRef.current) {
                explicitVoiceScrollRef.current = false;
              }

              if (isTelemetryEnabled()) {
                const cycle = telemetryCycleRef.current;
                scrollTracker.observe({
                  desiredScroll: step.effectiveDesiredScroll,
                  prevScrollTop,
                  afterScrollTop: container.scrollTop,
                  maxScroll,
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
          !manualOverrideActive
        ) {
          scrollDiffPxRef.current = 0;
          const step = stepAutoScroll(scrollStateRef.current, {
            actualScrollTop: container.scrollTop,
            maxScrollTop: maxScroll,
            speedPxPerSec: settingsRef.current.autoScrollSpeed,
            dt,
          });
          if (step.moved) {
            container.scrollTop = step.nextScrollTop;
            programmaticScrollTsRef.current = now;
            lastProgrammaticScrollTopRef.current = container.scrollTop;
            commitDomScrollTop(scrollStateRef.current, container.scrollTop);
          }
          if (step.reachedEnd) {
            isRunningRef.current = false;
            setIsRunning(false);
          }
        } else {
          scrollDiffPxRef.current = 0;
          // Keep virtual accumulator synced while paused, manual mode, or user wheel/touch scrolling
          syncVirtualScrollTop(scrollStateRef.current, container.scrollTop);
          lastProgrammaticScrollTopRef.current = container.scrollTop;
        }

        // Evaluate 4-state indicator transitions (zero re-renders unless discrete state string changes)
        syncTrackingState(now);

        // In auto/manual modes, broadcast lightweight cursor-tick (~12 Hz) so secondary iPads stay in lockstep
        if (
          remoteHostRef.current &&
          currentMode !== 'voice' &&
          now - lastScrollBroadcastTsRef.current >= 80
        ) {
          const ratio = maxScroll > 0 ? container.scrollTop / maxScroll : 0;
          if (Math.abs(ratio - lastBroadcastRatioRef.current) > 0.002) {
            lastBroadcastRatioRef.current = ratio;
            lastScrollBroadcastTsRef.current = now;
            remoteHostRef.current.broadcastCursorTick(
              {
                cursor: cursorRef.current,
                ratio,
                sec: elapsedSecRef.current,
                aligned: isAlignedRef.current,
                running: isRunningRef.current,
                mode: currentMode,
                trackingState: trackingStateRef.current,
              },
              buildRemoteState
            );
          }
        }
      }

      rafId = window.requestAnimationFrame(frame);
    };

    rafId = window.requestAnimationFrame(frame);
    return () => window.cancelAnimationFrame(rafId);
  }, [parsed.speakableTokens, buildRemoteState, syncTrackingState]);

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

  const theme = getPrompterThemeStyle(settings.theme);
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

  const interimDisplaySlice = liveInterimTranscript.slice(-28);
  const finalDisplayBudget = Math.max(14, 42 - interimDisplaySlice.length);
  const finalDisplaySlice = liveFinalTranscript.slice(-finalDisplayBudget);

  const footerStatusBadge = useMemo(() => {
    if (trackingState === 'reconnecting') {
      return {
        label: '重連中',
        cls: 'border border-rose-500/45 bg-rose-500/20 text-rose-300',
      };
    }
    if (trackingState === 'catching') {
      return {
        label: '追趕重對齊',
        cls: 'border border-sky-500/45 bg-sky-500/20 text-sky-300',
      };
    }
    if (trackingState === 'waiting' || !isAligned) {
      return {
        label: isRunning ? '等待語音' : '待命',
        cls: 'border border-amber-500/40 bg-amber-500/20 text-amber-300',
      };
    }
    return {
      label: '已鎖定',
      cls: 'border border-emerald-500/40 bg-emerald-500/20 text-emerald-300',
    };
  }, [trackingState, isAligned, isRunning]);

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
        <header className="z-30 flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#0d1017] px-2.5 py-2 sm:gap-2.5 sm:px-4 sm:py-2.5">
          {/* Left: Back + Title + Timer */}
          <div className="flex items-center gap-2 sm:gap-2.5">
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

            <div className="hidden max-w-36 truncate text-sm font-semibold text-white xl:block">
              {activeDoc?.title || '提詞模式'}
            </div>

            <div className="flex items-center gap-1.5 rounded-lg bg-black/40 px-2 py-1 text-[11px] ring-1 ring-white/10 sm:gap-2 sm:px-2.5 sm:text-xs">
              <span className="font-mono-num font-semibold text-cyan-300">
                {formatClock(elapsedSec)}
              </span>
              <span className="hidden text-slate-600 md:inline">/</span>
              <span
                className="font-mono-num hidden text-slate-400 md:inline"
                title="預估剩餘講時"
              >
                剩餘 {formatClock(estRemainingSec)}
              </span>
              <span className="font-mono-num text-[11px] text-emerald-400">
                {progressPct}%
              </span>
            </div>
          </div>

          {/* Center: Mode switcher + 3-Way Follow Preset Capsule / Auto Speed + Play/Pause + Reset */}
          <div className="order-3 flex w-full flex-wrap items-center justify-between gap-1.5 sm:order-none sm:w-auto sm:justify-center sm:gap-2">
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
                    <span className="md:hidden">{item.label}</span>
                    <span className="hidden md:inline">{item.fullLabel}</span>
                  </button>
                );
              })}
            </div>

            {/* Compact 3-way Follow Preset Quick Capsule (柔和 / 標準 / 靈敏) — voice mode only */}
            {mode === 'voice' && (
              <div
                data-testid="follow-preset-capsule"
                data-follow-preset={settings.followPreset}
                role="group"
                aria-label="跟隨節奏"
                className="inline-flex items-center gap-0.5 rounded-full border border-white/15 bg-black/45 p-0.5"
              >
                {FOLLOW_PRESET_ORDER.map((presetId) => {
                  const cfg = FOLLOW_PRESETS[presetId];
                  const active = settings.followPreset === presetId;
                  return (
                    <button
                      key={presetId}
                      type="button"
                      data-testid={`follow-preset-${presetId}`}
                      onClick={() => updateSettings({ followPreset: presetId })}
                      title={`${cfg.label}：${cfg.description}（前瞻 ${cfg.scrollLeadLines} 行）`}
                      className={`rounded-full px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer ${
                        active
                          ? theme.presetActiveBtn
                          : 'text-slate-300 hover:bg-white/10 hover:text-white'
                      }`}
                    >
                      {cfg.label}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Visual Auto-scroll speed − / + quick adjuster in auto mode */}
            {mode === 'auto' && (
              <div className="inline-flex items-center rounded-xl bg-black/45 ring-1 ring-white/15">
                <button
                  type="button"
                  data-testid="auto-speed-dec"
                  onClick={() =>
                    updateSettings({
                      autoScrollSpeed: Math.max(15, settings.autoScrollSpeed - 5),
                    })
                  }
                  title="減慢捲動速度 (↑)"
                  className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-l-xl p-2 text-slate-300 transition hover:bg-white/10 hover:text-white cursor-pointer"
                >
                  <Minus className="h-3.5 w-3.5" />
                </button>
                <span className="font-mono-num px-1.5 text-[11px] font-semibold text-cyan-300">
                  {settings.autoScrollSpeed} px/s
                </span>
                <button
                  type="button"
                  data-testid="auto-speed-inc"
                  onClick={() =>
                    updateSettings({
                      autoScrollSpeed: Math.min(220, settings.autoScrollSpeed + 5),
                    })
                  }
                  title="加快捲動速度 (↓)"
                  className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-r-xl p-2 text-slate-300 transition hover:bg-white/10 hover:text-white cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {mode !== 'manual' && (
              <button
                type="button"
                onClick={togglePlayPause}
                className={`flex flex-1 items-center justify-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-bold shadow-lg transition sm:flex-none sm:px-3.5 sm:py-2 cursor-pointer ${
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
                      <span className="md:hidden">開始</span>
                      <span className="hidden md:inline">開始收音</span>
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

          {/* Right: Quick Font Size, Remote, Chapters, Mirror, Simulator, Fullscreen, CleanMode, Settings */}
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
              <span className="hidden xl:inline">多機</span>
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
                    <div className="fixed top-[calc(var(--pwa-safe-top)+3.5rem)] right-3 left-3 z-50 rounded-xl border border-white/15 bg-[#11151d] p-2.5 shadow-2xl sm:absolute sm:top-full sm:right-0 sm:left-auto sm:mt-2 sm:w-64">
                      <div className="px-2 py-1 text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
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

      {/* Touch-friendly 44x44pt corner controls in Clean Mode (always visible without hover, respecting --pwa-safe-top) */}
      {cleanMode && (
        <div className="fixed top-[calc(var(--pwa-safe-top)+0.65rem)] right-3 z-40 flex items-center gap-2">
          {mode !== 'manual' && (
            <button
              type="button"
              onClick={togglePlayPause}
              title="開始／暫停"
              className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full shadow-lg ring-1 backdrop-blur-md transition active:scale-95 cursor-pointer ${
                isRunning
                  ? 'bg-rose-500/85 text-white ring-rose-300/50'
                  : 'bg-cyan-400/90 text-slate-950 ring-cyan-200/60'
              }`}
            >
              {isRunning ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
            </button>
          )}
          <button
            type="button"
            data-testid="clean-mode-exit-btn"
            onClick={() => setCleanMode(false)}
            title="退出純淨模式 (H / Esc)"
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-full border border-white/25 bg-slate-900/80 px-3.5 text-xs font-bold text-slate-50 shadow-[0_4px_14px_rgba(0,0,0,0.45)] backdrop-blur-md transition active:scale-95 cursor-pointer"
          >
            <X className="h-4 w-4 text-cyan-300" />
            <span>退出</span>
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
              clearLiveTranscriptState();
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
      <div
        onDoubleClick={handleStageDoubleClick}
        className="relative flex-1 overflow-hidden"
      >
        {/* Eye-line Soft Reading Band + 4-State Pure Dot (OUTSIDE mirrorTransform!) */}
        <EyeLineReadingBand
          guideLinePosition={settings.guideLinePosition}
          lineHeightPx={settings.fontSize * settings.lineHeight}
          showReadingGuide={settings.showReadingGuide}
          trackingState={trackingState}
          themeKey={settings.theme}
        />

        {/* Non-blocking consecutive miss hint pill at safe top edge (OUTSIDE mirrorTransform) */}
        {mode === 'voice' && isRunning && missStreak >= 3 && (
          <div
            data-testid="miss-streak-hint"
            data-miss-streak={missStreak}
            className={`pointer-events-none absolute left-1/2 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-amber-400/45 bg-amber-950/80 px-3.5 py-1 text-[11px] font-semibold whitespace-nowrap text-amber-100 shadow-lg backdrop-blur-md ${
              cleanMode ? 'top-16 sm:top-3' : 'top-3'
            }`}
          >
            <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
            <span>暫未對齊，可輕點文字跳轉</span>
          </div>
        )}

        {/* Non-blocking "Return to recognized cursor" pill when manually scrolled away in voice mode (OUTSIDE mirrorTransform) */}
        {mode === 'voice' && isManualDetached && (
          <button
            type="button"
            data-testid="return-to-cursor-btn"
            onClick={handleReturnToCursor}
            className="absolute right-4 bottom-4 z-30 inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-cyan-400/55 bg-slate-950/90 px-3.5 py-1.5 text-xs font-bold text-cyan-100 shadow-[0_4px_14px_rgba(0,0,0,0.5)] backdrop-blur-md transition hover:bg-slate-900 active:scale-95 cursor-pointer"
          >
            <CornerUpLeft className="h-3.5 w-3.5 text-cyan-300" />
            <span>回到目前辨識點</span>
          </button>
        )}

        {/* Top & Bottom subtle edge fade */}
        <div className="pointer-events-none absolute inset-x-0 top-0 z-10 h-6 bg-gradient-to-b from-black/45 to-transparent" />
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-14 bg-gradient-to-t from-black/65 to-transparent" />

        {/* Scrollable Script Container */}
        <div
          ref={scrollRef}
          onScroll={handleContainerScroll}
          onWheel={handleWheel}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchEnd}
          data-testid="prompter-scroll-container"
          data-cursor={cursor}
          className="prompter-scroll-hide relative h-full w-full touch-pan-y overflow-y-auto"
        >
          <PrompterScriptContent
            parsed={parsed}
            segmentTargetIndex={segmentTargetIndex}
            cursor={cursor}
            dimReadText={settings.dimReadText}
            theme={theme}
            fontSize={settings.fontSize}
            lineHeight={settings.lineHeight}
            contentWidth={settings.contentWidth}
            guideLinePosition={settings.guideLinePosition}
            mirrorTransform={mirrorTransform}
            segRefs={segRefs}
            onJumpToToken={jumpToToken}
          />
        </div>
      </div>

      {/* Bottom Live Telemetry & Transcript Footer */}
      {!cleanMode && (
        <footer className="z-20 flex flex-wrap items-center justify-between gap-3 border-t border-white/10 bg-[#0c0f15] px-4 py-2.5 text-xs">
          {/* Left: Mic Status + Honest Feedback (iPad Pulse vs Desktop 10-bar VU Meter) */}
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2">
              <span
                className={`h-2.5 w-2.5 rounded-full ${
                  mode === 'voice' && isRunning
                    ? trackingState === 'reconnecting'
                      ? 'fp-dot-reconnecting bg-rose-400 shadow-[0_0_8px_#fb7185]'
                      : trackingState === 'waiting'
                      ? 'fp-dot-waiting bg-amber-400 shadow-[0_0_8px_#fbbf24]'
                      : trackingState === 'catching'
                      ? 'fp-dot-catching bg-sky-400 shadow-[0_0_10px_#38bdf8]'
                      : 'fp-dot-tracking bg-emerald-400 shadow-[0_0_8px_#34d399]'
                    : mode === 'auto' && isRunning
                    ? 'bg-cyan-400'
                    : 'bg-slate-600'
                }`}
              />
              <span className="font-medium text-slate-200">
                {mode === 'voice'
                  ? isRunning
                    ? trackingState === 'reconnecting'
                      ? '語音重連中…'
                      : trackingState === 'waiting'
                      ? '等待語音輸入…'
                      : trackingState === 'catching'
                      ? '加速追趕重對齊…'
                      : '麥克風即時跟隨中'
                    : '待命中（按空白鍵開始）'
                  : mode === 'auto'
                  ? isRunning
                    ? `定速捲動 (${settings.autoScrollSpeed} px/s)`
                    : '定速模式已暫停'
                  : '手動捲動模式'}
              </span>
            </div>

            {/* Honest feedback: single-dot recognition pulse on iPad native Web Speech; real 10-bar VU on Desktop / Deepgram */}
            {mode === 'voice' &&
              (useExclusiveAppleSpeechUI ? (
                <div
                  data-testid="apple-speech-pulse"
                  data-pulsing={appleSpeechPulsing ? 'true' : 'false'}
                  title="iPad 原生語音辨識回傳脈動"
                  className="inline-flex items-center gap-1.5 rounded-full bg-white/5 px-2.5 py-0.5 text-[11px] text-slate-200 ring-1 ring-white/10"
                >
                  <span
                    className={`h-2 w-2 rounded-full transition-transform duration-150 ${
                      !isRunning
                        ? 'bg-slate-500'
                        : appleSpeechPulsing
                        ? 'scale-125 bg-cyan-300 shadow-[0_0_10px_#22d3ee]'
                        : 'fp-dot-tracking bg-cyan-400/80 shadow-[0_0_6px_rgba(34,211,238,0.55)]'
                    }`}
                  />
                  <span>{isRunning ? '辨識脈動' : '待命'}</span>
                </div>
              ) : (
                <div
                  data-testid="desktop-vu-meter"
                  className="flex h-4 items-end gap-0.5"
                  title="麥克風收音音量"
                >
                  {Array.from({ length: 10 }).map((_, idx) => (
                    <div
                      key={idx}
                      ref={(node) => {
                        vuBarRefs.current[idx] = node;
                      }}
                      className="w-1 rounded-full transition-colors duration-75"
                      style={{
                        height: `${35 + idx * 6.5}%`,
                        backgroundColor: 'rgba(255, 255, 255, 0.1)',
                      }}
                    />
                  ))}
                </div>
              ))}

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

          {/* Center: Live ASR Transcript Preview distinguishing solid final & light italic interim */}
          {settings.showLiveTranscript && (
            <div className="flex min-w-0 flex-1 items-center justify-center gap-2 px-2">
              {liveTranscript ? (
                <div className="flex max-w-xl items-center gap-2 truncate rounded-full bg-white/5 px-3 py-1 ring-1 ring-white/10">
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${footerStatusBadge.cls}`}
                  >
                    {footerStatusBadge.label}
                  </span>
                  <span className="truncate">
                    <span className="text-slate-400">「</span>
                    <span
                      data-testid="transcript-final"
                      className="text-slate-100"
                    >
                      {finalDisplaySlice}
                    </span>
                    <span
                      data-testid="transcript-interim"
                      className="text-sky-300/80 italic"
                    >
                      {interimDisplaySlice}
                    </span>
                    <span className="text-slate-400">」</span>
                  </span>
                </div>
              ) : (
                <span className="hidden text-slate-500 sm:inline">
                  點擊任一字詞即可重新定位 · 雙擊左右空白邊緣切換純淨模式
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
        <div className="pointer-events-none fixed top-1/2 left-1/2 z-50 -translate-x-1/2 -translate-y-1/2 rounded-2xl bg-black/80 px-5 py-3 text-center shadow-2xl ring-1 ring-cyan-400/40">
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
