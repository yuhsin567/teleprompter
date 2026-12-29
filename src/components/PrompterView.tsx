import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronRight,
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
  Terminal,
  AlertTriangle,
} from 'lucide-react';
import { useTeleprompterStore } from '../store/useTeleprompterStore';
import { parseScript } from '../engine/tokenizer';
import { alignSpokenText } from '../engine/aligner';
import { WebSpeechProvider } from '../services/speechProvider';
import {
  AudioLevelMonitor,
  listAudioInputDevices,
  type AudioInputDevice,
} from '../services/audioMonitor';
import { ScreenWakeLock } from '../services/wakeLock';
import type { PrompterMode, SpeechStatus } from '../types/teleprompter';
import { SettingsDrawer } from './SettingsDrawer';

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

  // Mutable refs for 60fps loop & speech callbacks without stale closures
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const segRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const cursorRef = useRef(0);
  const consecutiveMissesRef = useRef(0);
  const manualScrollUntilRef = useRef(0);
  const wheelSyncTimerRef = useRef<number | null>(null);
  const speechProviderRef = useRef<WebSpeechProvider | null>(null);
  const audioMonitorRef = useRef<AudioLevelMonitor | null>(null);
  const wakeLockRef = useRef<ScreenWakeLock | null>(null);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const isRunningRef = useRef(isRunning);
  isRunningRef.current = isRunning;

  const refreshDevices = useCallback(async () => {
    const devices = await listAudioInputDevices();
    setAudioDevices(devices);
  }, []);

  // Initialize services & Screen Wake Lock
  useEffect(() => {
    const speech = new WebSpeechProvider();
    const audio = new AudioLevelMonitor();
    const wakeLock = new ScreenWakeLock();

    speechProviderRef.current = speech;
    audioMonitorRef.current = audio;
    wakeLockRef.current = wakeLock;

    if (!speech.isSupported()) {
      setSpeechStatus('unsupported');
      setStatusMessage(
        '此瀏覽器不支援原生語音辨識，建議使用 Chrome / Edge，或切換為「定速捲動」。'
      );
    }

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
      speech.stop();
      audio.stop();
      wakeLock.release();
      if (wheelSyncTimerRef.current !== null) {
        window.clearTimeout(wheelSyncTimerRef.current);
      }
    };
  }, [refreshDevices]);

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
    (spokenText: string) => {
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
      } else {
        consecutiveMissesRef.current = Math.min(6, consecutiveMissesRef.current + 1);
        setIsAligned(false);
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

    speech.start(settingsRef.current.language, {
      onResult: (evt) => {
        if (modeRef.current === 'voice' && isRunningRef.current) {
          processSpokenText(evt.combinedTranscript);
        }
      },
      onStatusChange: (status, message) => {
        setSpeechStatus(status);
        setStatusMessage(message ?? '');
        if (status === 'error' || status === 'unsupported') {
          isRunningRef.current = false;
          setIsRunning(false);
          audio.stop();
          setMicLevel(0);
        }
      },
    });

    const ok = await audio.start(
      (level) => setMicLevel(level),
      settingsRef.current.selectedMicId || undefined
    );
    if (ok) {
      refreshDevices();
    }
  }, [processSpokenText, refreshDevices]);

  const stopVoiceTracking = useCallback(() => {
    speechProviderRef.current?.stop();
    audioMonitorRef.current?.stop();
    setMicLevel(0);
    isRunningRef.current = false;
    setIsRunning(false);
    setSpeechStatus('idle');
    setStatusMessage('');
  }, []);

  const togglePlayPause = useCallback(() => {
    if (mode === 'voice') {
      if (isRunning) {
        stopVoiceTracking();
      } else {
        startVoiceTracking();
      }
    } else if (mode === 'auto') {
      setIsRunning((prev) => !prev);
    }
  }, [mode, isRunning, startVoiceTracking, stopVoiceTracking]);

  const handleModeChange = useCallback(
    (nextMode: PrompterMode) => {
      if (nextMode === mode) return;
      // Stop active voice session when leaving voice mode
      if (mode === 'voice' && isRunning) {
        stopVoiceTracking();
      } else {
        setIsRunning(false);
      }
      setMode(nextMode);
    },
    [mode, isRunning, stopVoiceTracking]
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

      // Flush stale ASR transcript buffer & restart recognizer cleanly so
      // clicking backwards/forwards immediately resumes voice following here.
      if (modeRef.current === 'voice' && isRunningRef.current) {
        speechProviderRef.current?.resetContext();
      }
    },
    [parsed.speakableTokens.length]
  );

  const handleReset = useCallback(() => {
    jumpToToken(0);
    setElapsedSec(0);
    setLiveTranscript('');
    setIsAligned(false);
    if (scrollRef.current) {
      scrollRef.current.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, [jumpToToken]);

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
              const elTop = getRelativeOffsetTop(el, container);
              const desiredScroll = Math.max(
                0,
                elTop - guidePx + el.offsetHeight * 0.5
              );

              const diff = desiredScroll - container.scrollTop;
              if (Math.abs(diff) > 0.6) {
                const factor = 1 - Math.exp(-8.5 * dt);
                container.scrollTop += diff * factor;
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

      if (e.code === 'Space') {
        e.preventDefault();
        togglePlayPause();
      } else if (e.key === 'Escape') {
        if (settingsOpen) {
          setSettingsOpen(false);
        } else if (simOpen) {
          setSimOpen(false);
        } else {
          stopVoiceTracking();
          onExit();
        }
      } else if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        handleReset();
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        updateSettings({ mirrorHorizontal: !settingsRef.current.mirrorHorizontal });
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        toggleFullscreen();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (modeRef.current === 'auto') {
          updateSettings({
            autoScrollSpeed: Math.min(220, settingsRef.current.autoScrollSpeed + 10),
          });
        } else {
          jumpToToken(cursorRef.current + 12);
        }
      } else if (e.key === 'ArrowUp') {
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
    settingsOpen,
    simOpen,
    stopVoiceTracking,
    onExit,
    handleReset,
    updateSettings,
    toggleFullscreen,
    jumpToToken,
  ]);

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
      className={`relative flex h-screen w-screen flex-col overflow-hidden ${theme.bg} select-none`}
    >
      {/* Top Progress Hairline */}
      <div className="h-1 w-full bg-white/5">
        <div
          className="h-full bg-gradient-to-r from-cyan-400 to-emerald-400 transition-all duration-300"
          style={{ width: `${progressPct}%` }}
        />
      </div>

      {/* Top Broadcast Control Bar */}
      <header
        className={`z-30 flex flex-wrap items-center justify-between gap-3 border-b border-white/10 bg-[#0d1017]/95 px-4 py-2.5 backdrop-blur-md transition-opacity duration-300 ${
          isRunning ? 'opacity-65 hover:opacity-100' : 'opacity-100'
        }`}
      >
        {/* Left: Back + Title + Timer */}
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => {
              stopVoiceTracking();
              onExit();
            }}
            className="flex items-center gap-1.5 rounded-lg bg-white/5 px-2.5 py-1.5 text-xs font-medium text-slate-300 ring-1 ring-white/10 transition hover:bg-white/10 hover:text-white cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" />
            返回編輯
          </button>

          <div className="hidden max-w-44 truncate text-sm font-semibold text-white md:block">
            {activeDoc?.title || '提詞模式'}
          </div>

          <div className="flex items-center gap-2 rounded-lg bg-black/40 px-2.5 py-1 text-xs ring-1 ring-white/10">
            <span className="font-mono-num font-semibold text-cyan-300">
              {formatClock(elapsedSec)}
            </span>
            <span className="text-slate-600">/</span>
            <span className="font-mono-num text-slate-400" title="預估剩餘講時">
              剩餘 {formatClock(estRemainingSec)}
            </span>
            <span className="font-mono-num text-[11px] text-emerald-400">
              {progressPct}%
            </span>
          </div>
        </div>

        {/* Center: Mode switcher + Play/Pause + Reset */}
        <div className="flex items-center gap-2">
          <div className="flex rounded-xl bg-black/50 p-1 ring-1 ring-white/10">
            {(
              [
                { id: 'voice', label: '語音跟隨', icon: Mic },
                { id: 'auto', label: '定速捲動', icon: Gauge },
                { id: 'manual', label: '手動', icon: Hand },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              const active = mode === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleModeChange(item.id)}
                  className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition cursor-pointer ${
                    active
                      ? 'bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-400/40'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {item.label}
                </button>
              );
            })}
          </div>

          {mode !== 'manual' && (
            <button
              type="button"
              onClick={togglePlayPause}
              className={`flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold shadow-lg transition cursor-pointer ${
                isRunning
                  ? 'bg-rose-500 text-white shadow-rose-500/25 hover:bg-rose-400'
                  : 'bg-gradient-to-r from-cyan-400 to-emerald-400 text-slate-950 shadow-cyan-500/25 hover:brightness-110'
              }`}
            >
              {mode === 'voice' ? (
                isRunning ? (
                  <>
                    <MicOff className="h-4 w-4" />
                    暫停收音
                  </>
                ) : (
                  <>
                    <Mic className="h-4 w-4" />
                    開始收音跟隨
                  </>
                )
              ) : isRunning ? (
                <>
                  <Pause className="h-4 w-4" />
                  暫停捲動
                </>
              ) : (
                <>
                  <Play className="h-4 w-4" />
                  開始捲動
                </>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={handleReset}
            title="回到開頭 (R)"
            className="rounded-lg bg-white/5 p-2 text-slate-300 ring-1 ring-white/10 transition hover:bg-white/10 hover:text-white cursor-pointer"
          >
            <RotateCcw className="h-4 w-4" />
          </button>
        </div>

        {/* Right: Quick Font Size, Mirror, Simulator, Fullscreen, Settings */}
        <div className="flex items-center gap-1.5">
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
            className={`rounded-lg p-2 ring-1 transition cursor-pointer ${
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
            className="rounded-lg bg-white/5 p-2 text-slate-300 ring-1 ring-white/10 transition hover:bg-white/10 hover:text-white cursor-pointer"
          >
            {isFullscreen ? (
              <Minimize2 className="h-4 w-4" />
            ) : (
              <Maximize2 className="h-4 w-4" />
            )}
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
                processSpokenText(e.target.value);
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

        {/* Top & Bottom subtle vignette fade */}
        <div className="pointer-events-none absolute inset-x-0 top-0 z-10 h-16 bg-gradient-to-b from-black/75 to-transparent" />
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-20 bg-gradient-to-t from-black/80 to-transparent" />

        {/* Scrollable Script Container */}
        <div
          ref={scrollRef}
          onWheel={handleWheel}
          className="prompter-scroll-hide relative h-full w-full overflow-y-auto"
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
      <footer className="z-20 flex flex-wrap items-center justify-between gap-3 border-t border-white/10 bg-[#0c0f15]/95 px-4 py-2.5 text-xs backdrop-blur-md">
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
              <span className="text-slate-500">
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
          <kbd className="rounded bg-white/5 px-1.5 py-0.5 text-slate-300">R</kbd>
          <span>歸零</span>
        </div>
      </footer>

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
