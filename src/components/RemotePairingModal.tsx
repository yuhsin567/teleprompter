import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  Check,
  Copy,
  Monitor,
  PowerOff,
  RefreshCw,
  Smartphone,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { buildMirrorDisplayUrl, buildRemoteUrl } from '../services/remoteSync';
import type { RemoteConnectionStatus } from '../types/remote';

interface RemotePairingModalProps {
  open: boolean;
  onClose: () => void;
  roomCode: string;
  status: RemoteConnectionStatus;
  connectedCount: number;
  statusMessage: string;
  onRestartSession: () => void;
  onStopSession: () => void;
}

export const RemotePairingModal: React.FC<RemotePairingModalProps> = ({
  open,
  onClose,
  roomCode,
  status,
  connectedCount,
  statusMessage,
  onRestartSession,
  onStopSession,
}) => {
  const [targetRole, setTargetRole] = useState<'remote' | 'display'>('remote');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [copied, setCopied] = useState(false);

  const targetUrl = roomCode
    ? targetRole === 'display'
      ? buildMirrorDisplayUrl(roomCode)
      : buildRemoteUrl(roomCode)
    : '';

  useEffect(() => {
    if (!open || !targetUrl) return;
    let active = true;
    QRCode.toDataURL(targetUrl, {
      width: 220,
      margin: 2,
      color: {
        dark: '#0a0c10',
        light: '#ffffff',
      },
    })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl('');
      });
    return () => {
      active = false;
    };
  }, [open, targetUrl]);

  if (!open) return null;

  const handleCopy = async () => {
    if (!targetUrl) return;
    try {
      await navigator.clipboard.writeText(targetUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback ignored
    }
  };

  const formattedCode =
    roomCode.length === 6 ? `${roomCode.slice(0, 3)}-${roomCode.slice(3)}` : roomCode;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-2xl border border-white/10 bg-[#11151d] p-5 text-slate-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/10 pb-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-cyan-500/15 text-cyan-300 ring-1 ring-cyan-400/30">
              {targetRole === 'display' ? (
                <Monitor className="h-5 w-5" />
              ) : (
                <Smartphone className="h-5 w-5" />
              )}
            </div>
            <div>
              <h2 className="text-base font-bold text-white">多機連線：遙控與副螢幕同步</h2>
              <p className="text-xs text-slate-400">
                可同時連接多台手機遙控器與多台副 iPad 提詞螢幕
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Role switcher tabs */}
        <div className="mt-3.5 grid grid-cols-2 gap-1.5 rounded-xl bg-black/45 p-1 ring-1 ring-white/10">
          <button
            type="button"
            onClick={() => setTargetRole('remote')}
            className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold transition cursor-pointer ${
              targetRole === 'remote'
                ? 'bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-400/40'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Smartphone className="h-3.5 w-3.5" />
            手機遙控器
          </button>
          <button
            type="button"
            onClick={() => setTargetRole('display')}
            className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold transition cursor-pointer ${
              targetRole === 'display'
                ? 'bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-400/40'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Monitor className="h-3.5 w-3.5" />
            副 iPad 同步螢幕
          </button>
        </div>

        {/* Status Pill */}
        <div className="mt-3 flex items-center justify-between rounded-xl bg-black/40 px-3.5 py-2.5 ring-1 ring-white/10">
          <div className="flex items-center gap-2 text-xs">
            {status === 'connected' ? (
              <Wifi className="h-4 w-4 text-emerald-400" />
            ) : status === 'error' ? (
              <WifiOff className="h-4 w-4 text-rose-400" />
            ) : (
              <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-cyan-400" />
            )}
            <span
              className={
                status === 'connected'
                  ? 'font-semibold text-emerald-300'
                  : status === 'error'
                  ? 'text-rose-300'
                  : 'text-slate-200'
              }
            >
              {statusMessage ||
                (connectedCount > 0
                  ? `已連線 ${connectedCount} 台裝置（支援多台同時加入）`
                  : '等待其他裝置掃描 QR Code 連線…')}
            </span>
          </div>
          <button
            type="button"
            onClick={onRestartSession}
            title="重新產生配對碼"
            className="flex items-center gap-1 rounded-lg bg-white/5 px-2 py-1 text-[11px] text-slate-300 hover:bg-white/10 hover:text-white cursor-pointer"
          >
            <RefreshCw className="h-3 w-3" />
            重配
          </button>
        </div>

        {/* QR Code + Pairing Code */}
        <div className="mt-3.5 flex flex-col items-center rounded-2xl bg-black/30 p-4 text-center ring-1 ring-white/10">
          {qrDataUrl ? (
            <img
              src={qrDataUrl}
              alt={targetRole === 'display' ? '副螢幕同步 QR Code' : '手機遙控 QR Code'}
              className="h-44 w-44 rounded-xl bg-white p-2 shadow-lg"
            />
          ) : (
            <div className="flex h-44 w-44 items-center justify-center rounded-xl bg-white/5 text-xs text-slate-400">
              正在產生 QR Code…
            </div>
          )}

          <p className="mt-2.5 text-[11px] text-slate-400">
            {targetRole === 'display'
              ? '用第 2、第 3 台 iPad 掃描，立即全螢幕同步滾動（各自可獨立開關鏡像）'
              : '用多支手機掃描同一個碼，皆可同時即時控制進度、調字與改稿'}
          </p>

          <div className="mt-2.5 text-center">
            <div className="text-[10px] uppercase tracking-wider text-slate-500">
              多機共用配對碼
            </div>
            <div className="font-mono-num mt-0.5 text-xl font-bold tracking-[0.22em] text-cyan-300">
              {formattedCode}
            </div>
          </div>

          <button
            type="button"
            onClick={handleCopy}
            className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-xl bg-white/10 px-3 py-2 text-xs font-medium text-white transition hover:bg-white/15 cursor-pointer"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-400" />
                已複製{targetRole === 'display' ? '副螢幕同步' : '手機遙控'}網址
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                複製{targetRole === 'display' ? '副螢幕同步' : '手機遙控'}網址
              </>
            )}
          </button>
        </div>

        {/* Footer actions */}
        <div className="mt-4 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              onStopSession();
              onClose();
            }}
            className="flex items-center gap-1.5 rounded-xl bg-rose-500/15 px-3 py-2 text-xs font-medium text-rose-300 ring-1 ring-rose-500/30 transition hover:bg-rose-500/25 cursor-pointer"
          >
            <PowerOff className="h-3.5 w-3.5" />
            關閉多機連線
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl bg-gradient-to-r from-cyan-400 to-emerald-400 px-4 py-2 text-xs font-bold text-slate-950 transition hover:brightness-110 cursor-pointer"
          >
            隱藏視窗（背景維持連線）
          </button>
        </div>
      </div>
    </div>
  );
};
