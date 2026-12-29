import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy, QrCode, Radio, Wifi, X } from 'lucide-react';
import { buildScriptShareUrl } from '../services/scriptShare';
import { buildP2PTransferUrl, ScriptTransferSender } from '../services/remoteSync';

interface ShareScriptModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  content: string;
}

const MAX_STATIC_QR_URL_LENGTH = 2200;

export const ShareScriptModal: React.FC<ShareScriptModalProps> = ({
  open,
  onClose,
  title,
  content,
}) => {
  const [transferMode, setTransferMode] = useState<'static' | 'p2p'>('static');
  const [shareUrl, setShareUrl] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [p2pStatus, setP2pStatus] = useState('');
  const [p2pSent, setP2pSent] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    let active = true;
    let sender: ScriptTransferSender | null = null;
    setQrDataUrl('');
    setP2pStatus('');
    setP2pSent(false);

    const startP2P = () => {
      if (!active) return;
      setTransferMode('p2p');
      sender = new ScriptTransferSender({ title, content }, (status, msg) => {
        if (!active) return;
        setP2pStatus(msg);
        if (status === 'sent') setP2pSent(true);
      });
      const url = buildP2PTransferUrl(sender.code);
      setShareUrl(url);
      QRCode.toDataURL(url, {
        width: 240,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: { dark: '#080a0f', light: '#ffffff' },
      })
        .then((img) => {
          if (active) setQrDataUrl(img);
        })
        .catch(() => {});
    };

    buildScriptShareUrl({ title, content })
      .then(async (url) => {
        if (!active) return;
        if (url.length > MAX_STATIC_QR_URL_LENGTH) {
          // Automatically switch to WebRTC P2P QR transfer for arbitrarily long scripts
          startP2P();
          return;
        }
        setTransferMode('static');
        setShareUrl(url);
        try {
          const dataUrl = await QRCode.toDataURL(url, {
            width: 240,
            margin: 2,
            errorCorrectionLevel: url.length > 900 ? 'L' : 'M',
            color: { dark: '#080a0f', light: '#ffffff' },
          });
          if (active) setQrDataUrl(dataUrl);
        } catch {
          startP2P();
        }
      })
      .catch(() => {
        startP2P();
      });

    return () => {
      active = false;
      sender?.destroy();
    };
  }, [open, title, content]);

  if (!open) return null;

  const handleCopy = async () => {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-2xl border border-white/10 bg-[#11151d] p-5 text-slate-100 shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/10 pb-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/30">
              {transferMode === 'p2p' ? (
                <Radio className="h-5 w-5" />
              ) : (
                <QrCode className="h-5 w-5" />
              )}
            </div>
            <div>
              <h2 className="text-base font-bold text-white">傳送講稿到 iPad</h2>
              <p className="text-xs text-slate-400">
                {transferMode === 'p2p'
                  ? '長稿自動啟用 WebRTC 直傳通道（不限字數）'
                  : '純前端壓縮打包，跨網路掃碼即可直接匯入'}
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

        <div className="mt-4 flex flex-col items-center rounded-2xl bg-black/30 p-5 text-center ring-1 ring-white/10">
          <div className="mb-3 max-w-full truncate text-xs font-medium text-cyan-300">
            《{title || '未命名講稿'}》
          </div>

          {transferMode === 'p2p' && p2pStatus && (
            <div
              className={`mb-3 flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-medium ring-1 ${
                p2pSent
                  ? 'bg-emerald-500/20 text-emerald-300 ring-emerald-400/40'
                  : 'bg-cyan-500/15 text-cyan-200 ring-cyan-400/30'
              }`}
            >
              <Wifi className="h-3.5 w-3.5" />
              <span>{p2pStatus}</span>
            </div>
          )}

          {qrDataUrl ? (
            <>
              <img
                src={qrDataUrl}
                alt="傳送講稿 QR Code"
                className="h-56 w-56 rounded-xl bg-white p-2 shadow-lg"
              />
              <p className="mt-3 text-xs text-slate-400">
                {transferMode === 'p2p'
                  ? '請保持此視窗開啟，用 iPad 掃描後會自動點對點接收完整長稿'
                  : '用 iPad 相機掃描，開啟網頁後會自動將本篇講稿匯入 iPad 提詞機'}
              </p>
            </>
          ) : (
            <div className="flex h-56 w-56 items-center justify-center rounded-xl bg-white/5 text-xs text-slate-400">
              正在產生 QR Code…
            </div>
          )}

          <button
            type="button"
            onClick={handleCopy}
            disabled={!shareUrl}
            className="mt-4 flex w-full items-center justify-center gap-1.5 rounded-xl bg-gradient-to-r from-cyan-400 to-emerald-400 px-4 py-2.5 text-xs font-bold text-slate-950 transition hover:brightness-110 disabled:opacity-40 cursor-pointer"
          >
            {copied ? (
              <>
                <Check className="h-4 w-4" />
                已複製分享連結（可貼到 iPad 開啟）
              </>
            ) : (
              <>
                <Copy className="h-4 w-4" />
                複製講稿分享連結
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
