import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  ChevronRight,
  Eye,
  EyeOff,
  FlipHorizontal2,
  FlipVertical2,
  Monitor,
  RefreshCw,
  Smartphone,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { parseScript } from '../engine/tokenizer';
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
  resetMonotonicFloor,
  stepVoiceScroll,
  syncVirtualScrollTop,
} from '../engine/scrollController';
import { normalizeRoomCode, RemoteClientSession } from '../services/remoteSync';
import { ScreenWakeLock } from '../services/wakeLock';
import {
  createScrollTelemetryTracker,
  isTelemetryEnabled,
  recordTelemetry,
} from '../utils/telemetry';
import type { RemoteConnectionStatus, RemoteSyncState } from '../types/remote';

interface MirrorDisplayViewProps {
  initialRoomCode: string;
  onSwitchToRemote: (roomCode: string) => void;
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

/**
 * Full-screen synchronized secondary teleprompter display for multi-iPad / multi-camera shoots.
 * Mirrors script text, voice cursor, auto-scroll progress, theme, and typography from the Host
 * at 60fps while allowing independent local mirror flips per camera rig.
 */
export const MirrorDisplayView: React.FC<MirrorDisplayViewProps> = ({
  initialRoomCode,
  onSwitchToRemote,
  onExit,
}) => {
  const [roomCode, setRoomCode] = useState(() => normalizeRoomCode(initialRoomCode));
  const [inputCode, setInputCode] = useState(() => normalizeRoomCode(initialRoomCode));
  const [connectAttempt, setConnectAttempt] = useState(0);
  const [status, setStatus] = useState<RemoteConnectionStatus>('idle');
  const [statusMessage, setStatusMessage] = useState('');
  const [synced, setSynced] = useState<RemoteSyncState | null>(null);
  const [cleanMode, setCleanMode] = useState(false);

  // Allow each secondary iPad to override horizontal/vertical mirror for its own beam-splitter rig
  const [localMirrorH, setLocalMirrorH] = useState<boolean | null>(null);
  const [localMirrorV, setLocalMirrorV] = useState<boolean | null>(null);

  const clientRef = useRef<RemoteClientSession | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const segRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const syncedRef = useRef<RemoteSyncState | null>(null);
  syncedRef.current = synced;
  const scrollStateRef = useRef(createScrollControllerState(0));
  const lineCacheRef = useRef<LineLayoutCache>(createEmptyLineLayoutCache());
  const allowBackwardScrollRef = useRef(false);
  const lastMirrorScrollCursorRef = useRef<number | null>(null);
  const prevMirrorCursorRef = useRef<number | null>(null);
  const mirrorCycleSeqRef = useRef(0);
  const mirrorCycleRef = useRef<{
    id: number;
    t_cursor: number;
    cursor: number;
  } | null>(null);

  // Keep secondary iPad screen awake during shoots
  useEffect(() => {
    const wakeLock = new ScreenWakeLock();
    void wakeLock.acquire();
    const onVis = () => wakeLock.handleVisibilityChange();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      void wakeLock.release();
    };
  }, []);

  // Connect to Host room via WebRTC P2P
  useEffect(() => {
    if (!roomCode) {
      setStatus('idle');
      setStatusMessage('請輸入主提詞機「多機連線」顯示的 6 碼配對碼');
      return;
    }

    const client = new RemoteClientSession(
      roomCode,
      {
        onStatusChange: (nextStatus, msg) => {
          setStatus(nextStatus);
          setStatusMessage(msg ?? '');
        },
        onState: (state) => {
          if (
            state.mode !== 'voice' ||
            (lastMirrorScrollCursorRef.current !== null &&
              state.cursor < lastMirrorScrollCursorRef.current)
          ) {
            resetMonotonicFloor(scrollStateRef.current, 0);
            allowBackwardScrollRef.current = true;
          }
          lastMirrorScrollCursorRef.current = state.cursor;

          if (isTelemetryEnabled() && state.cursor !== prevMirrorCursorRef.current) {
            prevMirrorCursorRef.current = state.cursor;
            const tCursor = performance.now();
            const cycleId = ++mirrorCycleSeqRef.current;
            mirrorCycleRef.current = {
              id: cycleId,
              t_cursor: tCursor,
              cursor: state.cursor,
            };
            recordTelemetry({
              type: 'cursor_update',
              role: 'mirror',
              ts: tCursor,
              t_cursor: tCursor,
              cursor: state.cursor,
              scrollTop: scrollRef.current?.scrollTop ?? 0,
              source: 'remote',
              mode: state.mode,
            });
          }
          setSynced(state);
        },
      },
      { role: 'mirror' }
    );
    clientRef.current = client;

    return () => {
      client.destroy();
      clientRef.current = null;
    };
  }, [roomCode, connectAttempt]);

  const parsed = useMemo(() => parseScript(synced?.content ?? ''), [synced?.content]);
  const parsedRef = useRef(parsed);
  parsedRef.current = parsed;

  const isConnected = status === 'connected' && synced !== null;
  const mirrorH = localMirrorH !== null ? localMirrorH : (synced?.mirrorHorizontal ?? false);
  const mirrorV = localMirrorV !== null ? localMirrorV : (synced?.mirrorVertical ?? false);

  const rebuildLineCache = useCallback(() => {
    const container = scrollRef.current;
    const state = syncedRef.current;
    const linePx = state ? state.fontSize * state.lineHeight : 0;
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
    if (!isConnected) {
      lineCacheRef.current = createEmptyLineLayoutCache();
      return;
    }
    rebuildLineCache();
  }, [
    isConnected,
    parsed,
    synced?.fontSize,
    synced?.lineHeight,
    synced?.contentWidth,
    synced?.guideLinePosition,
    mirrorH,
    mirrorV,
    rebuildLineCache,
  ]);

  useEffect(() => {
    resetMonotonicFloor(scrollStateRef.current, 0);
    allowBackwardScrollRef.current = true;
  }, [synced?.scrollLeadLines]);

  useEffect(() => {
    if (!isConnected) return;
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
  }, [isConnected, parsed, rebuildLineCache]);

  // 60fps/120fps damped smooth scroll tracking Host cursor (voice) or scrollRatio (auto/manual)
  useEffect(() => {
    let rafId = 0;
    let lastTs = performance.now();
    const scrollTracker = createScrollTelemetryTracker('mirror');
    if (scrollRef.current) {
      syncVirtualScrollTop(scrollStateRef.current, scrollRef.current.scrollTop);
    }

    const frame = (now: number) => {
      const dt = Math.min(0.08, (now - lastTs) / 1000);
      lastTs = now;

      const container = scrollRef.current;
      const state = syncedRef.current;

      if (container && state) {
        let desiredScroll: number | null = null;
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        const linePx = state.fontSize * state.lineHeight;

        if (state.mode === 'voice' && parsed.speakableTokens.length > 0) {
          const guidePx = container.clientHeight * (state.guideLinePosition / 100);

          if (lineCacheRef.current.lines.length === 0 && segRefs.current.size > 0) {
            lineCacheRef.current = buildLineLayoutCache(
              parsed.speakableTokens,
              segRefs.current,
              container,
              linePx
            );
          }

          desiredScroll = computeDesiredScrollFromCache({
            cache: lineCacheRef.current,
            cursor: state.cursor,
            guideLinePx: guidePx,
            lineHeightPx: linePx,
            scrollLeadLines: state.scrollLeadLines,
            maxScrollTop: maxScroll,
          });

          if (desiredScroll === null) {
            const targetIdx = Math.min(state.cursor, parsed.speakableTokens.length - 1);
            const segId = parsed.speakableTokens[targetIdx]?.segmentId;
            const el = segId ? segRefs.current.get(segId) : undefined;
            if (el) {
              const elTop = getRelativeOffsetTop(el, container);
              desiredScroll = computeDesiredScrollTarget({
                elementTop: elTop,
                elementHeight: el.offsetHeight,
                guideLinePx: guidePx,
                lineHeightPx: linePx,
                scrollLeadLines: state.scrollLeadLines,
                maxScrollTop: maxScroll,
              });
            }
          }
        } else {
          desiredScroll = maxScroll * Math.max(0, Math.min(1, state.scrollRatio));
        }

        if (desiredScroll !== null) {
          const prevScrollTop = container.scrollTop;
          const allowBackward = allowBackwardScrollRef.current;
          const step = stepVoiceScroll(scrollStateRef.current, {
            desiredScroll,
            actualScrollTop: prevScrollTop,
            maxScrollTop: maxScroll,
            dt,
            lineHeightPx: linePx,
            monotonicGuard: {
              enabled: state.mode === 'voice',
              allowBackward,
            },
          });
          if (allowBackward) {
            allowBackwardScrollRef.current = false;
          }
          if (step.moved) {
            container.scrollTop = step.nextScrollTop;
            commitDomScrollTop(scrollStateRef.current, container.scrollTop);
          }

          if (isTelemetryEnabled()) {
            const cycle = mirrorCycleRef.current;
            scrollTracker.observe({
              desiredScroll: step.effectiveDesiredScroll,
              prevScrollTop,
              afterScrollTop: container.scrollTop,
              maxScroll,
              cursor: state.cursor,
              mode: state.mode,
              cycleId: cycle?.id,
              t_cursor: cycle?.t_cursor,
            });
          }
        }
      }

      rafId = window.requestAnimationFrame(frame);
    };

    rafId = window.requestAnimationFrame(frame);
    return () => window.cancelAnimationFrame(rafId);
  }, [parsed.speakableTokens]);

  const theme = THEME_STYLES[synced?.theme ?? 'obsidian'];

  const mirrorTransform = [
    mirrorH ? 'scaleX(-1)' : '',
    mirrorV ? 'scaleY(-1)' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const progressPct =
    synced && synced.speakableCount > 0
      ? Math.min(100, Math.round((synced.cursor / synced.speakableCount) * 100))
      : 0;

  return (
    <div
      className={`relative flex h-[100dvh] w-screen flex-col overflow-hidden ${theme.bg} pt-[var(--pwa-safe-top)] pb-[var(--pwa-safe-bottom)] text-slate-100 select-none`}
    >
      {/* Top Progress Hairline */}
      <div className="h-1 w-full bg-white/5">
        <div
          className="h-full bg-gradient-to-r from-cyan-400 to-emerald-400 transition-all duration-300"
          style={{ width: `${progressPct}%` }}
        />
      </div>

      {/* Compact Control Bar (hidden in clean filming mode) */}
      {!cleanMode && (
        <header className="z-30 flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#0d1017] px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={onExit}
              className="flex items-center gap-1 rounded-lg bg-white/5 px-2 py-1.5 text-xs text-slate-300 ring-1 ring-white/10 hover:bg-white/10 cursor-pointer"
            >
              <ArrowLeft className="h-4 w-4" />
              <span className="hidden sm:inline">離開</span>
            </button>

            <div className="flex items-center gap-1.5 rounded-lg bg-cyan-500/15 px-2.5 py-1 text-xs font-semibold text-cyan-300 ring-1 ring-cyan-400/30">
              <Monitor className="h-3.5 w-3.5" />
              <span>副提詞同步</span>
            </div>

            <div className="flex items-center gap-1.5 text-xs">
              {status === 'connected' ? (
                <Wifi className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <WifiOff className="h-3.5 w-3.5 text-amber-400" />
              )}
              <span
                className={`truncate max-w-44 sm:max-w-xs ${
                  status === 'connected' ? 'text-emerald-300' : 'text-slate-400'
                }`}
              >
                {status === 'connected' ? synced?.title || `已同步 (${roomCode})` : statusMessage}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {roomCode && (
              <button
                type="button"
                onClick={() => onSwitchToRemote(roomCode)}
                title="切換成手機遙控面板"
                className="flex items-center gap-1 rounded-lg bg-white/5 px-2.5 py-1.5 text-xs text-slate-200 ring-1 ring-white/10 hover:bg-white/10 cursor-pointer"
              >
                <Smartphone className="h-3.5 w-3.5 text-cyan-300" />
                <span className="hidden sm:inline">切遙控</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setLocalMirrorH(!mirrorH)}
              title="本機獨立水平鏡像"
              className={`rounded-lg p-1.5 ring-1 transition cursor-pointer ${
                mirrorH
                  ? 'bg-cyan-500/20 text-cyan-300 ring-cyan-400/40'
                  : 'bg-white/5 text-slate-300 ring-white/10'
              }`}
            >
              <FlipHorizontal2 className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={() => setLocalMirrorV(!mirrorV)}
              title="本機獨立垂直鏡像"
              className={`rounded-lg p-1.5 ring-1 transition cursor-pointer ${
                mirrorV
                  ? 'bg-cyan-500/20 text-cyan-300 ring-cyan-400/40'
                  : 'bg-white/5 text-slate-300 ring-white/10'
              }`}
            >
              <FlipVertical2 className="h-4 w-4" />
            </button>

            {roomCode && (
              <button
                type="button"
                onClick={() => setConnectAttempt((n) => n + 1)}
                title="重新連線"
                className="rounded-lg bg-white/5 p-1.5 text-slate-300 ring-1 ring-white/10 hover:bg-white/10 cursor-pointer"
              >
                <RefreshCw className="h-4 w-4" />
              </button>
            )}

            {isConnected && (
              <button
                type="button"
                onClick={() => setCleanMode(true)}
                title="純淨拍攝模式（隱藏頂部列）"
                className="rounded-lg bg-white/5 p-1.5 text-slate-300 ring-1 ring-white/10 hover:bg-white/10 cursor-pointer"
              >
                <EyeOff className="h-4 w-4" />
              </button>
            )}
          </div>
        </header>
      )}

      {/* Floating restore button in clean mode */}
      {cleanMode && (
        <div className="fixed right-3 top-[calc(var(--pwa-safe-top)+0.75rem)] z-40 opacity-35 transition hover:opacity-100">
          <button
            type="button"
            onClick={() => setCleanMode(false)}
            className="flex items-center gap-1 rounded-full bg-black/75 px-3 py-2 text-xs font-medium text-slate-200 ring-1 ring-white/20 cursor-pointer"
          >
            <Eye className="h-4 w-4 text-cyan-300" />
            顯示頂列
          </button>
        </div>
      )}

      {/* Waiting / Pairing Screen */}
      {!isConnected ? (
        <div className="flex flex-1 flex-col items-center justify-center p-6">
          <div className="w-full max-w-sm rounded-2xl border border-white/10 bg-[#11151d] p-6 text-center shadow-xl">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-cyan-500/15 text-cyan-300 ring-1 ring-cyan-400/30">
              <Monitor className="h-6 w-6" />
            </div>
            <h1 className="mt-3 text-lg font-bold text-white">同步副提詞螢幕</h1>
            <p className="mt-1 text-xs text-slate-400">
              {statusMessage || '輸入主提詞機的 6 碼配對碼，即可多台 iPad 同步顯示'}
            </p>
            <form
              className="mt-5 space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                const cleaned = normalizeRoomCode(inputCode);
                if (cleaned.length >= 4) {
                  setRoomCode(cleaned);
                  setConnectAttempt((n) => n + 1);
                }
              }}
            >
              <input
                type="text"
                value={inputCode}
                onChange={(e) => setInputCode(normalizeRoomCode(e.target.value))}
                placeholder="輸入 6 碼配對碼"
                maxLength={8}
                className="font-mono-num w-full rounded-xl border border-white/15 bg-black/50 px-4 py-3 text-center text-xl font-bold tracking-[0.25em] text-cyan-300 uppercase outline-none focus:border-cyan-400"
              />
              <button
                type="submit"
                disabled={inputCode.length < 4}
                className="w-full rounded-xl bg-gradient-to-r from-cyan-400 to-emerald-400 py-3 text-sm font-bold text-slate-950 transition disabled:opacity-40 cursor-pointer"
              >
                {status === 'connecting' ? '同步連線中…' : '連線同步顯示'}
              </button>
            </form>
          </div>
        </div>
      ) : (
        /* Synchronized Full-Screen Prompter Stage */
        <div className="relative flex-1 overflow-hidden">
          {synced.showReadingGuide && (
            <div
              className="pointer-events-none absolute inset-x-0 z-10 flex items-center"
              style={{ top: `${synced.guideLinePosition}%`, transform: 'translateY(-50%)' }}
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

          <div
            ref={scrollRef}
            data-testid="mirror-scroll-container"
            data-cursor={synced.cursor}
            className="prompter-scroll-hide relative h-full w-full touch-pan-y overflow-y-auto"
          >
            <div
              className="mx-auto transition-[max-width] duration-200"
              style={{
                maxWidth: `${synced.contentWidth}%`,
                paddingTop: `${synced.guideLinePosition}vh`,
                paddingBottom: '68vh',
                paddingLeft: '1.5rem',
                paddingRight: '1.5rem',
                transform: mirrorTransform || undefined,
              }}
            >
              <div
                className={`font-medium tracking-wide ${theme.text}`}
                style={{
                  fontSize: `${synced.fontSize}px`,
                  lineHeight: synced.lineHeight,
                }}
              >
                {parsed.paragraphs.map((para) => {
                  if (para.segments.length === 0) {
                    return <div key={para.index} className="h-[0.65em]" />;
                  }

                  return (
                    <p key={para.index} className="mb-[0.6em] break-words">
                      {para.segments.map((seg) => {
                        if (seg.kind === 'chapter') {
                          return (
                            <span
                              key={seg.id}
                              className="my-2 inline-flex items-center gap-2 rounded-xl border border-cyan-400/35 bg-cyan-500/15 px-3 py-1 align-middle text-[0.55em] font-bold tracking-normal text-cyan-300"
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
                              className="mx-1.5 inline-block rounded-lg border border-amber-400/35 bg-amber-500/15 px-2.5 py-0.5 align-middle text-[0.58em] font-semibold leading-snug text-amber-300"
                            >
                              {seg.text}
                            </span>
                          );
                        }
                        if (seg.kind === 'space' || seg.kind === 'punct') {
                          return (
                            <span key={seg.id} className="opacity-85">
                              {seg.text}
                            </span>
                          );
                        }

                        const start = seg.speakableStart ?? 0;
                        const end = seg.speakableEnd ?? start + 1;
                        const isRead = end <= synced.cursor;
                        const isCurrent = start <= synced.cursor && synced.cursor < end;
                        const isNextFew = start > synced.cursor && start <= synced.cursor + 2;

                        let segClass =
                          'cursor-pointer rounded-md transition-colors duration-200 hover:bg-white/10';
                        if (isCurrent) {
                          segClass += ` px-0.5 ${theme.activeBg}`;
                        } else if (isRead && synced.dimReadText) {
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
                            onClick={() =>
                              clientRef.current?.sendCommand({
                                type: 'jump-token',
                                tokenIndex: start,
                              })
                            }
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
      )}
    </div>
  );
};
