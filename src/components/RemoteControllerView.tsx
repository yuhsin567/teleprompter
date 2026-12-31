import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  ChevronDown,
  ChevronUp,
  Edit3,
  FlipHorizontal2,
  FlipVertical2,
  Gauge,
  Hand,
  Mic,
  MicOff,
  Minus,
  Monitor,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Sliders,
  Smartphone,
  Wifi,
  WifiOff,
  FileText,
} from 'lucide-react';
import { parseScript } from '../engine/tokenizer';
import {
  DEFAULT_FOLLOW_PRESET,
  FOLLOW_PRESETS,
  FOLLOW_PRESET_ORDER,
} from '../engine/followPresets';
import { normalizeRoomCode, RemoteClientSession } from '../services/remoteSync';
import type {
  RemoteCommand,
  RemoteConnectionStatus,
  RemoteSyncState,
} from '../types/remote';
import type { PrompterMode } from '../types/teleprompter';

interface RemoteControllerViewProps {
  initialRoomCode: string;
  onSwitchToDisplay: (roomCode: string) => void;
  onExitRemote: () => void;
}

type RemoteTab = 'script' | 'controls' | 'edit';

export const REMOTE_AUTO_SPEED_BUTTON_CLASS =
  'inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-white/10 text-white active:bg-white/20 cursor-pointer';

function formatClock(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = Math.floor(totalSeconds % 60);
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

export const RemoteControllerView: React.FC<RemoteControllerViewProps> = ({
  initialRoomCode,
  onSwitchToDisplay,
  onExitRemote,
}) => {
  const [roomCode, setRoomCode] = useState(() => normalizeRoomCode(initialRoomCode));
  const [inputCode, setInputCode] = useState(() => normalizeRoomCode(initialRoomCode));
  const [connectAttempt, setConnectAttempt] = useState(0);
  const [status, setStatus] = useState<RemoteConnectionStatus>('idle');
  const [statusMessage, setStatusMessage] = useState('');
  const [remoteState, setRemoteState] = useState<RemoteSyncState | null>(null);
  const [activeTab, setActiveTab] = useState<RemoteTab>('script');

  // Local draft for live script editing on phone
  const [draftTitle, setDraftTitle] = useState('');
  const [draftContent, setDraftContent] = useState('');
  const [draftDirty, setDraftDirty] = useState(false);
  const [sentNotice, setSentNotice] = useState(false);

  const clientRef = useRef<RemoteClientSession | null>(null);
  const scriptScrollRef = useRef<HTMLDivElement | null>(null);
  const activeSegRef = useRef<HTMLSpanElement | null>(null);
  const lastPreviewScrollTsRef = useRef(0);
  const previewScrollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!roomCode) {
      setStatus('idle');
      setStatusMessage('請輸入 iPad 畫面上的 6 碼配對碼');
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
          setRemoteState(state);
        },
      },
      { role: 'remote' }
    );
    clientRef.current = client;

    return () => {
      client.destroy();
      clientRef.current = null;
    };
  }, [roomCode, connectAttempt]);

  // Keep draft synced when user is not actively editing
  useEffect(() => {
    if (remoteState && !draftDirty) {
      setDraftTitle(remoteState.title);
      setDraftContent(remoteState.content);
    }
  }, [remoteState, draftDirty]);

  const parsed = useMemo(
    () => parseScript(remoteState?.content ?? ''),
    [remoteState?.content]
  );

  // Keep current spoken word visible inside phone script preview with band-deadzone
  // & 220ms throttling so rapid cursor ticks never thrash smooth-scroll animations.
  useEffect(() => {
    if (activeTab !== 'script') return;

    const alignPreview = () => {
      const container = scriptScrollRef.current;
      const el = activeSegRef.current;
      if (!container || !el) return;

      const cRect = container.getBoundingClientRect();
      const eRect = el.getBoundingClientRect();
      const relTop = eRect.top - cRect.top;
      const relBottom = eRect.bottom - cRect.top;
      const bandTop = cRect.height * 0.28;
      const bandBottom = cRect.height * 0.68;

      if (relTop >= bandTop && relBottom <= bandBottom) {
        return;
      }

      const targetTop = Math.max(
        0,
        container.scrollTop + relTop - cRect.height * 0.42
      );
      lastPreviewScrollTsRef.current = performance.now();
      container.scrollTo({ top: targetTop, behavior: 'smooth' });
    };

    const now = performance.now();
    const elapsed = now - lastPreviewScrollTsRef.current;
    if (previewScrollTimerRef.current !== null) {
      window.clearTimeout(previewScrollTimerRef.current);
      previewScrollTimerRef.current = null;
    }

    if (elapsed >= 220) {
      alignPreview();
    } else {
      previewScrollTimerRef.current = window.setTimeout(() => {
        previewScrollTimerRef.current = null;
        alignPreview();
      }, 220 - elapsed);
    }

    return () => {
      if (previewScrollTimerRef.current !== null) {
        window.clearTimeout(previewScrollTimerRef.current);
        previewScrollTimerRef.current = null;
      }
    };
  }, [remoteState?.cursor, activeTab]);

  const send = (cmd: RemoteCommand) => {
    clientRef.current?.sendCommand(cmd);
  };

  const progressPct =
    remoteState && remoteState.speakableCount > 0
      ? Math.min(100, Math.round((remoteState.cursor / remoteState.speakableCount) * 100))
      : 0;

  const isConnected = status === 'connected' && remoteState !== null;

  return (
    <div className="flex h-[100dvh] w-screen flex-col overflow-hidden bg-[#080a0f] pt-[var(--pwa-safe-top)] text-slate-100">
      {/* Top Bar */}
      <header className="flex items-center justify-between gap-2 border-b border-white/10 bg-[#0e121a] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-cyan-500/15 text-cyan-300 ring-1 ring-cyan-400/30">
            <Smartphone className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-sm font-bold text-white">
                {remoteState?.title || 'FlowPrompt 遙控器'}
              </span>
            </div>
            <div className="flex items-center gap-1.5 text-[11px]">
              {status === 'connected' ? (
                <Wifi className="h-3 w-3 text-emerald-400" />
              ) : (
                <WifiOff className="h-3 w-3 text-amber-400" />
              )}
              <span
                className={
                  status === 'connected'
                    ? 'text-emerald-300'
                    : status === 'error'
                    ? 'text-rose-300'
                    : 'text-slate-400'
                }
              >
                {statusMessage || (roomCode ? `房間 ${roomCode}` : '未連線')}
              </span>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {roomCode && (
            <button
              type="button"
              onClick={() => onSwitchToDisplay(roomCode)}
              title="切換為同步副提詞螢幕"
              className="flex items-center gap-1 rounded-lg bg-emerald-500/15 px-2 py-1.5 text-xs font-medium text-emerald-300 ring-1 ring-emerald-400/30 active:bg-emerald-500/25 cursor-pointer"
            >
              <Monitor className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">副螢幕</span>
            </button>
          )}
          {roomCode && (
            <button
              type="button"
              onClick={() => setConnectAttempt((n) => n + 1)}
              title="重新連線"
              className="rounded-lg bg-white/5 p-2 text-slate-300 ring-1 ring-white/10 active:bg-white/15 cursor-pointer"
            >
              <RefreshCw className="h-4 w-4" />
            </button>
          )}
          <button
            type="button"
            onClick={onExitRemote}
            className="flex items-center gap-1 rounded-lg bg-white/5 px-2.5 py-1.5 text-xs text-slate-300 ring-1 ring-white/10 active:bg-white/15 cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            主畫面
          </button>
        </div>
      </header>

      {/* Progress Bar */}
      <div className="h-1 w-full bg-white/5">
        <div
          className="h-full bg-gradient-to-r from-cyan-400 to-emerald-400 transition-all duration-300"
          style={{ width: `${progressPct}%` }}
        />
      </div>

      {/* If not yet connected, show pairing code input & status */}
      {!isConnected ? (
        <div className="flex flex-1 flex-col items-center justify-center p-6">
          <div className="w-full max-w-sm rounded-2xl border border-white/10 bg-[#11151d] p-6 text-center shadow-xl">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-cyan-500/15 text-cyan-300 ring-1 ring-cyan-400/30">
              <Smartphone className="h-6 w-6" />
            </div>
            <h1 className="mt-3 text-lg font-bold text-white">連接提詞機</h1>
            <p className="mt-1 text-xs text-slate-400">
              {statusMessage || '請輸入 iPad 提詞模式「手機遙控」顯示的 6 碼配對碼'}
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
                {status === 'connecting' ? '連線中…' : '開始連線遙控'}
              </button>
            </form>
          </div>
        </div>
      ) : (
        <>
          {/* Primary Transport Deck (Always accessible with one thumb) */}
          <div className="space-y-2.5 border-b border-white/10 bg-[#0d1118] px-3.5 py-3">
            {/* Mode Switcher + Progress */}
            <div className="flex items-center justify-between gap-2">
              <div className="flex flex-1 rounded-xl bg-black/50 p-1 ring-1 ring-white/10">
                {(
                  [
                    { id: 'voice', label: '語音', icon: Mic },
                    { id: 'auto', label: '定速', icon: Gauge },
                    { id: 'manual', label: '手動', icon: Hand },
                  ] as { id: PrompterMode; label: string; icon: typeof Mic }[]
                ).map((item) => {
                  const Icon = item.icon;
                  const active = remoteState.mode === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => send({ type: 'set-mode', mode: item.id })}
                      className={`flex flex-1 items-center justify-center gap-1 rounded-lg py-1.5 text-xs font-semibold transition cursor-pointer ${
                        active
                          ? 'bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-400/40'
                          : 'text-slate-400'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      {item.label}
                    </button>
                  );
                })}
              </div>

              <div className="font-mono-num shrink-0 rounded-lg bg-black/40 px-2.5 py-1.5 text-xs ring-1 ring-white/10">
                <span className="text-cyan-300">{formatClock(remoteState.elapsedSec)}</span>
                <span className="mx-1 text-slate-600">·</span>
                <span className="text-emerald-400">{progressPct}%</span>
              </div>
            </div>

            {/* Play/Pause + Quick Jump */}
            <div className="grid grid-cols-4 gap-2">
              <button
                type="button"
                onClick={() => send({ type: 'nudge-cursor', delta: -15 })}
                className="flex flex-col items-center justify-center rounded-xl bg-white/5 py-2.5 text-[11px] font-medium text-slate-200 ring-1 ring-white/10 active:bg-white/15 cursor-pointer"
              >
                <ChevronUp className="h-4 w-4 text-cyan-300" />
                往前跳
              </button>

              <button
                type="button"
                disabled={remoteState.mode === 'manual'}
                onClick={() => send({ type: 'toggle-play' })}
                className={`col-span-2 flex items-center justify-center gap-2 rounded-xl py-3 text-sm font-bold shadow-lg transition disabled:opacity-40 cursor-pointer ${
                  remoteState.isRunning
                    ? 'bg-rose-500 text-white active:bg-rose-600'
                    : 'bg-gradient-to-r from-cyan-400 to-emerald-400 text-slate-950 active:brightness-95'
                }`}
              >
                {remoteState.mode === 'voice' ? (
                  remoteState.isRunning ? (
                    <>
                      <MicOff className="h-4 w-4" />
                      暫停收音
                    </>
                  ) : (
                    <>
                      <Mic className="h-4 w-4" />
                      開始收音
                    </>
                  )
                ) : remoteState.isRunning ? (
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

              <button
                type="button"
                onClick={() => send({ type: 'nudge-cursor', delta: 15 })}
                className="flex flex-col items-center justify-center rounded-xl bg-white/5 py-2.5 text-[11px] font-medium text-slate-200 ring-1 ring-white/10 active:bg-white/15 cursor-pointer"
              >
                <ChevronDown className="h-4 w-4 text-cyan-300" />
                往後跳
              </button>
            </div>
          </div>

          {/* Tab Body */}
          <div ref={scriptScrollRef} className="flex-1 overflow-y-auto px-4 py-3">
            {activeTab === 'script' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between text-xs text-slate-400">
                  <span>點擊任一字詞，iPad 立即跳轉並繼續聽讀</span>
                  <button
                    type="button"
                    onClick={() => send({ type: 'reset' })}
                    className="flex items-center gap-1 rounded-lg bg-white/5 px-2 py-1 text-[11px] text-slate-200 ring-1 ring-white/10 active:bg-white/15 cursor-pointer"
                  >
                    <RotateCcw className="h-3 w-3" />
                    回到開頭
                  </button>
                </div>

                {parsed.chapters.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {parsed.chapters.map((ch) => (
                      <button
                        key={ch.id}
                        type="button"
                        onClick={() =>
                          send({ type: 'jump-token', tokenIndex: ch.targetTokenIndex })
                        }
                        className="flex items-center gap-1 rounded-lg bg-cyan-500/15 px-2.5 py-1.5 text-xs font-medium text-cyan-200 ring-1 ring-cyan-400/30 active:bg-cyan-500/30 cursor-pointer"
                      >
                        <Bookmark className="h-3 w-3 text-cyan-400" />
                        {ch.title}
                      </button>
                    ))}
                  </div>
                )}

                {remoteState.liveTranscript && (
                  <div className="truncate rounded-lg bg-cyan-500/10 px-3 py-1.5 text-xs text-cyan-200 ring-1 ring-cyan-400/20">
                    即時辨識：「{remoteState.liveTranscript.slice(-36)}」
                  </div>
                )}

                <div className="rounded-2xl border border-white/10 bg-[#0d1017] p-4 text-base leading-relaxed">
                  {parsed.paragraphs.map((para) => {
                    if (para.segments.length === 0) {
                      return <div key={para.index} className="h-3" />;
                    }
                    return (
                      <p key={para.index} className="mb-3 break-words">
                        {para.segments.map((seg) => {
                          if (seg.kind === 'chapter') {
                            const ch = parsed.chapters.find(
                              (c) => c.paragraphIndex === para.index
                            );
                            return (
                              <span
                                key={seg.id}
                                onClick={() =>
                                  send({
                                    type: 'jump-token',
                                    tokenIndex: ch?.targetTokenIndex ?? 0,
                                  })
                                }
                                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-cyan-500/15 px-2.5 py-1 text-xs font-bold text-cyan-300 ring-1 ring-cyan-400/30"
                              >
                                <Bookmark className="h-3.5 w-3.5" />
                                {seg.text}
                              </span>
                            );
                          }
                          if (seg.kind === 'cue') {
                            return (
                              <span
                                key={seg.id}
                                className="mx-1 inline-block rounded bg-amber-500/15 px-1.5 py-0.5 text-xs font-medium text-amber-300"
                              >
                                {seg.text}
                              </span>
                            );
                          }
                          if (seg.kind === 'space' || seg.kind === 'punct') {
                            return <span key={seg.id}>{seg.text}</span>;
                          }
                          const start = seg.speakableStart ?? 0;
                          const end = seg.speakableEnd ?? start + 1;
                          const isRead = end <= remoteState.cursor;
                          const isCurrent =
                            start <= remoteState.cursor && remoteState.cursor < end;

                          return (
                            <span
                              key={seg.id}
                              ref={isCurrent ? activeSegRef : undefined}
                              onClick={() => send({ type: 'jump-token', tokenIndex: start })}
                              className={`cursor-pointer rounded px-0.5 transition ${
                                isCurrent
                                  ? 'bg-cyan-400/30 font-bold text-cyan-100 ring-1 ring-cyan-400/60'
                                  : isRead
                                  ? 'text-slate-500'
                                  : 'text-slate-100 active:bg-white/15'
                              }`}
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
            )}

            {activeTab === 'controls' && (
              <div className="space-y-4">
                {/* 3-Way Follow Preset Capsule + Lead Lines Fine-Tuning */}
                <div className="space-y-3.5 rounded-2xl border border-white/10 bg-[#0d1017] p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-200">跟隨節奏</span>
                    <div
                      data-testid="remote-follow-preset-capsule"
                      data-follow-preset={remoteState.followPreset ?? DEFAULT_FOLLOW_PRESET}
                      role="group"
                      aria-label="手機遙控跟隨節奏"
                      className="inline-flex items-center gap-0.5 rounded-full border border-white/15 bg-black/50 p-0.5"
                    >
                      {FOLLOW_PRESET_ORDER.map((presetId) => {
                        const cfg = FOLLOW_PRESETS[presetId];
                        const active =
                          (remoteState.followPreset ?? DEFAULT_FOLLOW_PRESET) === presetId;
                        return (
                          <button
                            key={presetId}
                            type="button"
                            data-testid={`remote-follow-preset-${presetId}`}
                            onClick={() =>
                              send({
                                type: 'update-settings',
                                patch: { followPreset: presetId },
                              })
                            }
                            className={`rounded-full px-3 py-1 text-xs font-semibold transition cursor-pointer ${
                              active
                                ? 'bg-cyan-400 text-slate-950'
                                : 'text-slate-300 active:bg-white/10'
                            }`}
                          >
                            {cfg.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div>
                    <div className="mb-1.5 flex items-center justify-between text-xs">
                      <span className="text-slate-300">前瞻行數 (lead)</span>
                      <span className="font-mono-num text-cyan-300">
                        {remoteState.scrollLeadLines === 0
                          ? '關閉'
                          : `${Number(remoteState.scrollLeadLines.toFixed(2))} 行`}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          send({
                            type: 'update-settings',
                            patch: {
                              scrollLeadLines: Math.max(
                                0,
                                Number((remoteState.scrollLeadLines - 0.25).toFixed(2))
                              ),
                            },
                          })
                        }
                        className="rounded-xl bg-white/10 p-2 text-white active:bg-white/20 cursor-pointer"
                      >
                        <Minus className="h-3.5 w-3.5" />
                      </button>
                      <input
                        type="range"
                        min={0}
                        max={2.5}
                        step={0.25}
                        value={remoteState.scrollLeadLines}
                        onChange={(e) =>
                          send({
                            type: 'update-settings',
                            patch: { scrollLeadLines: Number(e.target.value) },
                          })
                        }
                        className="flex-1 accent-cyan-400"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          send({
                            type: 'update-settings',
                            patch: {
                              scrollLeadLines: Math.min(
                                2.5,
                                Number((remoteState.scrollLeadLines + 0.25).toFixed(2))
                              ),
                            },
                          })
                        }
                        className="rounded-xl bg-white/10 p-2 text-white active:bg-white/20 cursor-pointer"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>

                {/* Font Size */}
                <div className="rounded-2xl border border-white/10 bg-[#0d1017] p-4">
                  <div className="mb-2 flex items-center justify-between text-xs">
                    <span className="font-semibold text-slate-200">字體大小</span>
                    <span className="font-mono-num text-cyan-300">
                      {remoteState.fontSize} px（{Math.round(remoteState.fontSize * 0.75)} pt）
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        send({
                          type: 'update-settings',
                          patch: { fontSize: Math.max(28, remoteState.fontSize - 6) },
                        })
                      }
                      className="rounded-xl bg-white/10 p-2.5 text-white active:bg-white/20 cursor-pointer"
                    >
                      <Minus className="h-4 w-4" />
                    </button>
                    <input
                      type="range"
                      min={28}
                      max={160}
                      step={2}
                      value={remoteState.fontSize}
                      onChange={(e) =>
                        send({
                          type: 'update-settings',
                          patch: { fontSize: Number(e.target.value) },
                        })
                      }
                      className="flex-1 accent-cyan-400"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        send({
                          type: 'update-settings',
                          patch: { fontSize: Math.min(160, remoteState.fontSize + 6) },
                        })
                      }
                      className="rounded-xl bg-white/10 p-2.5 text-white active:bg-white/20 cursor-pointer"
                    >
                      <Plus className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                {/* Auto Scroll Speed */}
                <div className="rounded-2xl border border-white/10 bg-[#0d1017] p-4">
                  <div className="mb-2 flex items-center justify-between text-xs">
                    <span className="font-semibold text-slate-200">定速捲動速度</span>
                    <span className="font-mono-num text-cyan-300">
                      {remoteState.autoScrollSpeed} px/s
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      data-testid="remote-auto-speed-dec"
                      onClick={() =>
                        send({
                          type: 'update-settings',
                          patch: {
                            autoScrollSpeed: Math.max(15, remoteState.autoScrollSpeed - 5),
                          },
                        })
                      }
                      aria-label="減慢捲動速度"
                      className={REMOTE_AUTO_SPEED_BUTTON_CLASS}
                    >
                      <Minus className="h-3.5 w-3.5" />
                    </button>
                    <input
                      type="range"
                      min={15}
                      max={220}
                      step={5}
                      value={remoteState.autoScrollSpeed}
                      onChange={(e) =>
                        send({
                          type: 'update-settings',
                          patch: { autoScrollSpeed: Number(e.target.value) },
                        })
                      }
                      className="flex-1 accent-cyan-400"
                    />
                    <button
                      type="button"
                      data-testid="remote-auto-speed-inc"
                      onClick={() =>
                        send({
                          type: 'update-settings',
                          patch: {
                            autoScrollSpeed: Math.min(220, remoteState.autoScrollSpeed + 5),
                          },
                        })
                      }
                      aria-label="加快捲動速度"
                      className={REMOTE_AUTO_SPEED_BUTTON_CLASS}
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* Content Width & Guide Line */}
                <div className="space-y-4 rounded-2xl border border-white/10 bg-[#0d1017] p-4">
                  <div>
                    <div className="mb-1.5 flex justify-between text-xs">
                      <span className="text-slate-300">文字寬度</span>
                      <span className="font-mono-num text-cyan-300">
                        {remoteState.contentWidth}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min={45}
                      max={95}
                      step={1}
                      value={remoteState.contentWidth}
                      onChange={(e) =>
                        send({
                          type: 'update-settings',
                          patch: { contentWidth: Number(e.target.value) },
                        })
                      }
                      className="w-full accent-cyan-400"
                    />
                  </div>
                  <div>
                    <div className="mb-1.5 flex justify-between text-xs">
                      <span className="text-slate-300">閱讀焦點線位置</span>
                      <span className="font-mono-num text-cyan-300">
                        {remoteState.guideLinePosition}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min={20}
                      max={50}
                      step={2}
                      value={remoteState.guideLinePosition}
                      onChange={(e) =>
                        send({
                          type: 'update-settings',
                          patch: { guideLinePosition: Number(e.target.value) },
                        })
                      }
                      className="w-full accent-cyan-400"
                    />
                  </div>
                </div>

                {/* Mirror Toggles */}
                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() =>
                      send({
                        type: 'update-settings',
                        patch: { mirrorHorizontal: !remoteState.mirrorHorizontal },
                      })
                    }
                    className={`flex items-center justify-center gap-2 rounded-xl py-3 text-xs font-semibold ring-1 transition cursor-pointer ${
                      remoteState.mirrorHorizontal
                        ? 'bg-cyan-500/20 text-cyan-300 ring-cyan-400/50'
                        : 'bg-white/5 text-slate-300 ring-white/10'
                    }`}
                  >
                    <FlipHorizontal2 className="h-4 w-4" />
                    水平鏡像
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      send({
                        type: 'update-settings',
                        patch: { mirrorVertical: !remoteState.mirrorVertical },
                      })
                    }
                    className={`flex items-center justify-center gap-2 rounded-xl py-3 text-xs font-semibold ring-1 transition cursor-pointer ${
                      remoteState.mirrorVertical
                        ? 'bg-cyan-500/20 text-cyan-300 ring-cyan-400/50'
                        : 'bg-white/5 text-slate-300 ring-white/10'
                    }`}
                  >
                    <FlipVertical2 className="h-4 w-4" />
                    垂直鏡像
                  </button>
                </div>
              </div>
            )}

            {activeTab === 'edit' && (
              <div className="flex h-full flex-col gap-3">
                <p className="text-xs text-slate-400">
                  現場臨時改稿後按「同步推送到提詞機」，iPad 會立刻更新文字內容。
                </p>
                <input
                  type="text"
                  value={draftTitle}
                  onChange={(e) => {
                    setDraftTitle(e.target.value);
                    setDraftDirty(true);
                  }}
                  placeholder="講稿標題"
                  className="rounded-xl border border-white/10 bg-[#0d1017] px-3 py-2 text-sm font-semibold text-white outline-none focus:border-cyan-400"
                />
                <textarea
                  value={draftContent}
                  onChange={(e) => {
                    setDraftContent(e.target.value);
                    setDraftDirty(true);
                  }}
                  rows={10}
                  className="flex-1 resize-none rounded-xl border border-white/10 bg-[#0d1017] p-3 text-sm leading-relaxed text-slate-100 outline-none focus:border-cyan-400"
                />
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setDraftTitle(remoteState.title);
                      setDraftContent(remoteState.content);
                      setDraftDirty(false);
                    }}
                    className="rounded-xl bg-white/5 px-3.5 py-2.5 text-xs font-medium text-slate-300 ring-1 ring-white/10 cursor-pointer"
                  >
                    還原
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      send({
                        type: 'update-script',
                        title: draftTitle,
                        content: draftContent,
                      });
                      setDraftDirty(false);
                      setSentNotice(true);
                      window.setTimeout(() => setSentNotice(false), 1800);
                    }}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-gradient-to-r from-cyan-400 to-emerald-400 py-2.5 text-xs font-bold text-slate-950 cursor-pointer"
                  >
                    <Send className="h-3.5 w-3.5" />
                    {sentNotice ? '已同步到提詞機！' : '同步推送到提詞機'}
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Bottom Tab Navigation */}
          <nav className="grid grid-cols-3 border-t border-white/10 bg-[#0e121a] pb-[var(--pwa-safe-bottom)]">
            {(
              [
                { id: 'script', label: '同步與跳句', icon: FileText },
                { id: 'controls', label: '字體與畫面', icon: Sliders },
                { id: 'edit', label: '現場改稿', icon: Edit3 },
              ] as { id: RemoteTab; label: string; icon: typeof FileText }[]
            ).map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`flex flex-col items-center gap-1 py-2.5 text-[11px] font-medium transition cursor-pointer ${
                    active ? 'text-cyan-300' : 'text-slate-400'
                  }`}
                >
                  <Icon className="h-4 w-4" />
                  {tab.label}
                </button>
              );
            })}
          </nav>
        </>
      )}
    </div>
  );
};
