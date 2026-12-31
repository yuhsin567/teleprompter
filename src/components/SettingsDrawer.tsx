import React from 'react';
import {
  FlipHorizontal2,
  FlipVertical2,
  RefreshCw,
  RotateCcw,
  X,
} from 'lucide-react';
import { useTeleprompterStore } from '../store/useTeleprompterStore';
import {
  FOLLOW_PRESETS,
  FOLLOW_PRESET_ORDER,
} from '../engine/followPresets';
import type { AudioInputDevice } from '../services/audioMonitor';
import type {
  AlignmentSensitivity,
  PrompterTheme,
  SpeechEngine,
  SpeechLanguage,
} from '../types/teleprompter';

interface SettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  audioDevices: AudioInputDevice[];
  onRefreshDevices: () => void;
}

export const SettingsDrawer: React.FC<SettingsDrawerProps> = ({
  open,
  onClose,
  audioDevices,
  onRefreshDevices,
}) => {
  const settings = useTeleprompterStore((s) => s.settings);
  const activeDeviceProfile = useTeleprompterStore((s) => s.activeDeviceProfile);
  const updateSettings = useTeleprompterStore((s) => s.updateSettings);
  const resetSettings = useTeleprompterStore((s) => s.resetSettings);

  const deviceLabel =
    activeDeviceProfile === 'mobile'
      ? '手機'
      : activeDeviceProfile === 'tablet'
      ? '平板 / iPad'
      : '電腦';

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50 backdrop-blur-xs">
      <div className="flex h-full w-full max-w-sm flex-col border-l border-white/10 bg-[#11151d] pt-[var(--pwa-safe-top)] pb-[var(--pwa-safe-bottom)] text-slate-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
          <h2 className="text-base font-bold text-white">提詞機設定</h2>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={resetSettings}
              title="還原預設設定"
              className="flex items-center gap-1 rounded-lg bg-white/5 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-white/10 cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              重設
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white cursor-pointer"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-6 overflow-y-auto px-5 py-5">
          {/* Section: Voice recognition */}
          <section className="space-y-3.5">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-cyan-400">
              語音跟隨與麥克風
            </h3>

            <div>
              <label className="mb-1.5 block text-xs text-slate-300">
                跟隨節奏預設（可再於下方微調細項）
              </label>
              <div className="grid grid-cols-3 gap-1.5">
                {FOLLOW_PRESET_ORDER.map((presetId) => {
                  const cfg = FOLLOW_PRESETS[presetId];
                  const active = settings.followPreset === presetId;
                  return (
                    <button
                      key={presetId}
                      type="button"
                      onClick={() => updateSettings({ followPreset: presetId })}
                      className={`rounded-lg px-2 py-2 text-center transition cursor-pointer ${
                        active
                          ? 'bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-400/50'
                          : 'bg-white/5 text-slate-400 hover:bg-white/10'
                      }`}
                    >
                      <div className="text-xs font-semibold">{cfg.label}</div>
                      <div className="text-[10px] opacity-75">
                        前瞻 {cfg.scrollLeadLines} 行
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label className="mb-1.5 block text-xs text-slate-300">語音辨識引擎</label>
              <div className="grid grid-cols-2 gap-1.5">
                {(
                  [
                    { id: 'browser', label: '瀏覽器原生', desc: '完全免費' },
                    { id: 'deepgram', label: 'Deepgram 雲端', desc: 'iPad 高穩定' },
                  ] as { id: SpeechEngine; label: string; desc: string }[]
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => updateSettings({ speechEngine: item.id })}
                    className={`rounded-lg px-2 py-2 text-center transition cursor-pointer ${
                      settings.speechEngine === item.id
                        ? 'bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-400/50'
                        : 'bg-white/5 text-slate-400 hover:bg-white/10'
                    }`}
                  >
                    <div className="text-xs font-semibold">{item.label}</div>
                    <div className="text-[10px] opacity-75">{item.desc}</div>
                  </button>
                ))}
              </div>
            </div>

            {settings.speechEngine === 'deepgram' && (
              <div className="rounded-xl border border-cyan-500/25 bg-cyan-950/20 p-3">
                <label className="mb-1.5 block text-xs font-medium text-cyan-200">
                  Deepgram API Key（自備）
                </label>
                <input
                  type="password"
                  value={settings.deepgramApiKey}
                  onChange={(e) => updateSettings({ deepgramApiKey: e.target.value })}
                  placeholder="貼上你的 Deepgram API Key…"
                  className="w-full rounded-lg border border-white/15 bg-black/50 px-3 py-2 text-xs text-white outline-none focus:border-cyan-400"
                />
                <p className="mt-1.5 text-[11px] leading-relaxed text-slate-400">
                  金鑰僅儲存在此裝置瀏覽器中，透過 WebSocket 加密直連 Deepgram Nova-2，iPad Safari 連續收音最穩定。
                </p>
              </div>
            )}

            <div>
              <label className="mb-1.5 block text-xs text-slate-300">辨識語言</label>
              <select
                value={settings.language}
                onChange={(e) =>
                  updateSettings({ language: e.target.value as SpeechLanguage })
                }
                className="w-full rounded-lg border border-white/10 bg-[#1a202c] px-3 py-2 text-sm text-white outline-none focus:border-cyan-400"
              >
                <option value="zh-TW">繁體中文（台灣，支援中英夾雜）</option>
                <option value="zh-CN">簡體中文（普通話）</option>
                <option value="en-US">English (US)</option>
              </select>
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label className="text-xs text-slate-300">麥克風裝置（音量監測）</label>
                <button
                  type="button"
                  onClick={onRefreshDevices}
                  className="flex items-center gap-1 text-[11px] text-cyan-400 hover:text-cyan-300 cursor-pointer"
                >
                  <RefreshCw className="h-3 w-3" />
                  重新整理
                </button>
              </div>
              <select
                value={settings.selectedMicId}
                onChange={(e) => updateSettings({ selectedMicId: e.target.value })}
                className="w-full rounded-lg border border-white/10 bg-[#1a202c] px-3 py-2 text-sm text-white outline-none focus:border-cyan-400"
              >
                <option value="">系統預設麥克風</option>
                {audioDevices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1.5 block text-xs text-slate-300">對齊容錯靈敏度</label>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    { id: 'strict', label: '嚴格', desc: '防誤跳' },
                    { id: 'balanced', label: '平衡', desc: '推薦' },
                    { id: 'relaxed', label: '寬鬆', desc: '易跟上' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() =>
                      updateSettings({ sensitivity: item.id as AlignmentSensitivity })
                    }
                    className={`rounded-lg px-2 py-2 text-center transition cursor-pointer ${
                      settings.sensitivity === item.id
                        ? 'bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-400/50'
                        : 'bg-white/5 text-slate-400 hover:bg-white/10'
                    }`}
                  >
                    <div className="text-xs font-semibold">{item.label}</div>
                    <div className="text-[10px] opacity-75">{item.desc}</div>
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="text-slate-300">抗環境噪音門檻（過濾冷氣／底噪）</span>
                <span className="font-mono-num text-cyan-300">
                  {settings.micNoiseGate === 0
                    ? '關閉'
                    : `${Math.round(settings.micNoiseGate * 100)}%`}
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={0.4}
                step={0.02}
                value={settings.micNoiseGate}
                onChange={(e) => updateSettings({ micNoiseGate: Number(e.target.value) })}
                className="w-full accent-cyan-400"
              />
            </div>
          </section>

          {/* Section: Display & Layout */}
          <section className="space-y-4 border-t border-white/10 pt-5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-cyan-400">
                版面與閱讀視角
              </h3>
              <span className="rounded bg-white/5 px-2 py-0.5 text-[10px] text-slate-300 ring-1 ring-white/10">
                獨立記憶：{deviceLabel}
              </span>
            </div>

            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="text-slate-300">字體大小</span>
                <span className="font-mono-num text-cyan-300">
                  {settings.fontSize} px（{Math.round(settings.fontSize * 0.75)} pt）
                </span>
              </div>
              <input
                type="range"
                min={28}
                max={160}
                step={2}
                value={settings.fontSize}
                onChange={(e) => updateSettings({ fontSize: Number(e.target.value) })}
                className="w-full accent-cyan-400"
              />
            </div>

            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="text-slate-300">文字寬度（縮窄可減少眼球掃視）</span>
                <span className="font-mono-num text-cyan-300">{settings.contentWidth}%</span>
              </div>
              <input
                type="range"
                min={45}
                max={95}
                step={1}
                value={settings.contentWidth}
                onChange={(e) => updateSettings({ contentWidth: Number(e.target.value) })}
                className="w-full accent-cyan-400"
              />
            </div>

            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="text-slate-300">行距</span>
                <span className="font-mono-num text-cyan-300">{settings.lineHeight.toFixed(1)}</span>
              </div>
              <input
                type="range"
                min={1.3}
                max={2.2}
                step={0.1}
                value={settings.lineHeight}
                onChange={(e) => updateSettings({ lineHeight: Number(e.target.value) })}
                className="w-full accent-cyan-400"
              />
            </div>

            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="text-slate-300">閱讀焦點線位置（靠上更貼近鏡頭）</span>
                <span className="font-mono-num text-cyan-300">{settings.guideLinePosition}%</span>
              </div>
              <input
                type="range"
                min={20}
                max={50}
                step={2}
                value={settings.guideLinePosition}
                onChange={(e) =>
                  updateSettings({ guideLinePosition: Number(e.target.value) })
                }
                className="w-full accent-cyan-400"
              />
            </div>

            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="text-slate-300">語音跟隨視線提前量（超前捲動）</span>
                <span className="font-mono-num text-cyan-300">
                  {settings.scrollLeadLines === 0
                    ? '關閉'
                    : `超前 ${Number(settings.scrollLeadLines.toFixed(2))} 行`}
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={2.5}
                step={0.25}
                value={settings.scrollLeadLines}
                onChange={(e) =>
                  updateSettings({ scrollLeadLines: Number(e.target.value) })
                }
                className="w-full accent-cyan-400"
              />
            </div>

            <div>
              <label className="mb-1.5 block text-xs text-slate-300">背景對比主題</label>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    { id: 'obsidian', label: '深曜黑' },
                    { id: 'pure-black', label: '純黑抗反光' },
                    { id: 'contrast-yellow', label: '高對比黃字' },
                  ] as { id: PrompterTheme; label: string }[]
                ).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => updateSettings({ theme: t.id })}
                    className={`rounded-lg px-2 py-2 text-xs font-medium transition cursor-pointer ${
                      settings.theme === t.id
                        ? 'bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-400/50'
                        : 'bg-white/5 text-slate-400 hover:bg-white/10'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Mirror controls */}
            <div className="grid grid-cols-2 gap-2 pt-1">
              <button
                type="button"
                onClick={() =>
                  updateSettings({ mirrorHorizontal: !settings.mirrorHorizontal })
                }
                className={`flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium transition cursor-pointer ${
                  settings.mirrorHorizontal
                    ? 'bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-400/50'
                    : 'bg-white/5 text-slate-300 hover:bg-white/10'
                }`}
              >
                <FlipHorizontal2 className="h-4 w-4" />
                水平鏡像
              </button>
              <button
                type="button"
                onClick={() =>
                  updateSettings({ mirrorVertical: !settings.mirrorVertical })
                }
                className={`flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium transition cursor-pointer ${
                  settings.mirrorVertical
                    ? 'bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-400/50'
                    : 'bg-white/5 text-slate-300 hover:bg-white/10'
                }`}
              >
                <FlipVertical2 className="h-4 w-4" />
                垂直鏡像
              </button>
            </div>
          </section>

          {/* Section: Toggles & Auto-scroll speed */}
          <section className="space-y-3 border-t border-white/10 pt-5">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-cyan-400">
              輔助顯示與備援捲速
            </h3>

            {[
              {
                key: 'showReadingGuide' as const,
                label: '顯示閱讀焦點基準線',
              },
              {
                key: 'dimReadText' as const,
                label: '已朗讀文字自動淡化',
              },
              {
                key: 'showLiveTranscript' as const,
                label: '顯示底部即時辨識字幕',
              },
            ].map((item) => (
              <label
                key={item.key}
                className="flex cursor-pointer items-center justify-between rounded-lg bg-white/5 px-3 py-2.5 text-xs text-slate-200"
              >
                <span>{item.label}</span>
                <input
                  type="checkbox"
                  checked={settings[item.key]}
                  onChange={(e) => updateSettings({ [item.key]: e.target.checked })}
                  className="h-4 w-4 accent-cyan-400"
                />
              </label>
            ))}

            <div>
              <label className="mb-1.5 block text-xs text-slate-300">開場倒數計時</label>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    { sec: 0, label: '不倒數' },
                    { sec: 3, label: '3 秒（推薦）' },
                    { sec: 5, label: '5 秒' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.sec}
                    type="button"
                    onClick={() => updateSettings({ countdownSeconds: item.sec })}
                    className={`rounded-lg px-2 py-2 text-xs font-medium transition cursor-pointer ${
                      settings.countdownSeconds === item.sec
                        ? 'bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-400/50'
                        : 'bg-white/5 text-slate-400 hover:bg-white/10'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="pt-1">
              <div className="mb-1 flex justify-between text-xs">
                <span className="text-slate-300">目標語速基準（即時語速錶參考）</span>
                <span className="font-mono-num text-cyan-300">
                  {settings.wordsPerMinute} 字/分
                </span>
              </div>
              <input
                type="range"
                min={120}
                max={340}
                step={10}
                value={settings.wordsPerMinute}
                onChange={(e) =>
                  updateSettings({ wordsPerMinute: Number(e.target.value) })
                }
                className="w-full accent-cyan-400"
              />
            </div>

            <div className="pt-1">
              <div className="mb-1 flex justify-between text-xs">
                <span className="text-slate-300">定速模式捲動速度</span>
                <span className="font-mono-num text-cyan-300">
                  {settings.autoScrollSpeed} px/s
                </span>
              </div>
              <input
                type="range"
                min={15}
                max={220}
                step={5}
                value={settings.autoScrollSpeed}
                onChange={(e) =>
                  updateSettings({ autoScrollSpeed: Number(e.target.value) })
                }
                className="w-full accent-cyan-400"
              />
            </div>
          </section>

          {/* Section: Bluetooth presenter & keyboard reference */}
          <section className="space-y-2 border-t border-white/10 pt-5">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-cyan-400">
              藍牙遙控器／簡報筆快捷鍵
            </h3>
            <div className="space-y-1.5 rounded-xl bg-white/5 p-3 text-[11px] text-slate-300">
              <div className="flex justify-between">
                <span>開始／暫停</span>
                <span className="font-mono-num text-cyan-300">Space · B · . · F5</span>
              </div>
              <div className="flex justify-between">
                <span>往前跳句（重唸）</span>
                <span className="font-mono-num text-cyan-300">PageUp · ↑ · ←</span>
              </div>
              <div className="flex justify-between">
                <span>往後跳句（快轉）</span>
                <span className="font-mono-num text-cyan-300">PageDown · ↓ · →</span>
              </div>
              <div className="flex justify-between">
                <span>上／下一個段落書籤</span>
                <span className="font-mono-num text-cyan-300">[ / ]</span>
              </div>
              <div className="flex justify-between">
                <span>鏡像 · 全螢幕 · 純淨模式 · 歸零</span>
                <span className="font-mono-num text-cyan-300">M · F · H · R</span>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};
