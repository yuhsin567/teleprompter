import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  Check,
  Copy,
  PowerOff,
  RefreshCw,
  Smartphone,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { buildRemoteUrl } from '../services/remoteSync';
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
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [copied, setCopied] = useState(false);

  const remoteUrl = roomCode ? buildRemoteUrl(roomCode) : '';

  useEffect(() => {
    if (!open || !remoteUrl) return;
    let active = true;
    QRCode.toDataURL(remoteUrl, {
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
  }, [open, remoteUrl]);

  if (!open) return null;

  const handleCopy = async () => {
    if (!remoteUrl) return;
    try {
      await navigator.clipboard.writeText(remoteUrl);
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
              <Smartphone className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-white">手機遠端遙控</h2>
              <p className="text-xs text-slate-400">
                用手機掃描即可遙控開始、調速、跳句與改稿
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

        {/* Status Pill */}
        <div className="mt-4 flex items-center justify-between rounded-xl bg-black/40 px-3.5 py-2.5 ring-1 ring-white/10">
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
                  ? `已連線 ${connectedCount} 台遙控裝置`
                  : '等待手機掃描連線…')}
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
        <div className="mt-4 flex flex-col items-center rounded-2xl bg-black/30 p-5 ring-1 ring-white/10">
          {qrDataUrl ? (
            <img
              src={qrDataUrl}
              alt="手機遙控 QR Code"
              className="h-48 w-48 rounded-xl bg-white p-2 shadow-lg"
            />
          ) : (
            <div className="flex h-48 w-48 items-center justify-center rounded-xl bg-white/5 text-xs text-slate-400">
              正在產生 QR Code…
            </div>
          )}

          <div className="mt-4 text-center">
            <div className="text-[11px] uppercase tracking-wider text-slate-400">
              配對碼
            </div>
            <div className="font-mono-num mt-0.5 text-2xl font-bold tracking-[0.22em] text-cyan-300">
              {formattedCode}
            </div>
          </div>

          <button
            type="button"
            onClick={handleCopy}
            className="mt-3.5 flex w-full items-center justify-center gap-1.5 rounded-xl bg-white/10 px-3 py-2 text-xs font-medium text-white transition hover:bg-white/15 cursor-pointer"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-400" />
                已複製遙控網址
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                複製遙控網址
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
            關閉遙控連線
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
