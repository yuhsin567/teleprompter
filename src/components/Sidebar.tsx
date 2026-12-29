import React, { useRef } from 'react';
import {
  Copy,
  Download,
  FileText,
  Monitor,
  Plus,
  Radio,
  Smartphone,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useTeleprompterStore } from '../store/useTeleprompterStore';
import { parseScript } from '../engine/tokenizer';

function formatDuration(tokenCount: number, wpm: number): string {
  const totalSec = Math.max(0, Math.round((tokenCount / Math.max(60, wpm)) * 60));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins} 分 ${secs.toString().padStart(2, '0')} 秒` : `${secs} 秒`;
}

interface SidebarProps {
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onOpenRemote: () => void;
  onOpenMirrorDisplay: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  mobileOpen,
  onCloseMobile,
  onOpenRemote,
  onOpenMirrorDisplay,
}) => {
  const scripts = useTeleprompterStore((s) => s.scripts);
  const activeScriptId = useTeleprompterStore((s) => s.activeScriptId);
  const wpm = useTeleprompterStore((s) => s.settings.wordsPerMinute);
  const selectScript = useTeleprompterStore((s) => s.selectScript);
  const createScript = useTeleprompterStore((s) => s.createScript);
  const duplicateScript = useTeleprompterStore((s) => s.duplicateScript);
  const deleteScript = useTeleprompterStore((s) => s.deleteScript);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleImportFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      if (file.name.toLowerCase().endsWith('.json')) {
        try {
          const parsed = JSON.parse(text) as {
            scripts?: Array<{ title?: string; content?: string }>;
          };
          if (Array.isArray(parsed.scripts)) {
            for (const item of [...parsed.scripts].reverse()) {
              if (typeof item.content === 'string') {
                createScript(
                  typeof item.title === 'string' && item.title.trim()
                    ? item.title.trim()
                    : '匯入的講稿',
                  item.content
                );
              }
            }
            return;
          }
        } catch {
          // Fall through to plain text import
        }
      }
      const baseName = file.name.replace(/\.(txt|md|markdown|json)$/i, '');
      createScript(baseName || '匯入的講稿', text);
    };
    reader.readAsText(file, 'utf-8');
    e.target.value = '';
  };

  const handleExportBackup = () => {
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      scripts: scripts.map((s) => ({ title: s.title, content: s.content })),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `flowprompt-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <>
      {/* Mobile Drawer Backdrop */}
      {mobileOpen && (
        <div
          onClick={onCloseMobile}
          className="fixed inset-0 z-40 bg-black/65 md:hidden"
        />
      )}

      <aside
        className={`fixed inset-y-0 left-0 z-50 flex h-full w-72 max-w-[84vw] shrink-0 flex-col border-r border-white/10 bg-[#0e1117] pt-[var(--pwa-safe-top)] pb-[var(--pwa-safe-bottom)] transition-transform duration-200 ease-out md:static md:z-auto md:w-64 md:translate-x-0 md:pt-0 md:pb-0 lg:w-72 ${
          mobileOpen ? 'translate-x-0 shadow-2xl' : '-translate-x-full'
        }`}
      >
        {/* Brand header */}
        <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-cyan-400 to-emerald-400 text-slate-950 shadow-lg shadow-cyan-500/20">
              <Radio className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-bold tracking-tight text-white">FlowPrompt</h1>
              <p className="text-[11px] text-slate-400">語音跟隨智慧提詞機</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="關閉選單"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white md:hidden cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

      {/* Actions */}
      <div className="flex gap-2 p-3">
        <button
          type="button"
          onClick={() => {
            createScript('新講稿', '');
            onCloseMobile();
          }}
          className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-cyan-500/15 px-3 py-2 text-xs font-medium text-cyan-300 ring-1 ring-cyan-400/30 transition hover:bg-cyan-500/25 cursor-pointer"
        >
          <Plus className="h-4 w-4" />
          新增講稿
        </button>
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          title="匯入 .txt、.md 或全部講稿備份 .json"
          className="flex items-center justify-center gap-1 rounded-lg bg-white/5 px-3 py-2 text-xs font-medium text-slate-300 ring-1 ring-white/10 transition hover:bg-white/10 cursor-pointer"
        >
          <Upload className="h-3.5 w-3.5" />
          匯入
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".txt,.md,.markdown,.json"
          onChange={handleImportFile}
          className="hidden"
        />
      </div>

      {/* Script list */}
      <div className="flex-1 space-y-1 overflow-y-auto px-2.5 pb-4">
        <div className="px-2 pb-1 pt-1 text-[11px] font-medium uppercase tracking-wider text-slate-500">
          我的講稿 ({scripts.length})
        </div>

        {scripts.map((doc) => {
          const isActive = doc.id === activeScriptId;
          const count = parseScript(doc.content).speakableCount;
          return (
            <div
              key={doc.id}
              onClick={() => {
                selectScript(doc.id);
                onCloseMobile();
              }}
              className={`group relative flex cursor-pointer flex-col rounded-xl px-3 py-2.5 transition ${
                isActive
                  ? 'bg-white/10 text-white ring-1 ring-cyan-400/40'
                  : 'text-slate-300 hover:bg-white/5'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <FileText
                    className={`h-4 w-4 shrink-0 ${
                      isActive ? 'text-cyan-400' : 'text-slate-500'
                    }`}
                  />
                  <span className="truncate text-sm font-medium">
                    {doc.title || '未命名講稿'}
                  </span>
                </div>

                <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
                  <button
                    type="button"
                    title="複製講稿"
                    onClick={(e) => {
                      e.stopPropagation();
                      duplicateScript(doc.id);
                    }}
                    className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white cursor-pointer"
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    title="刪除講稿"
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteScript(doc.id);
                    }}
                    className="rounded p-1 text-slate-400 hover:bg-rose-500/20 hover:text-rose-300 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="mt-1.5 flex items-center gap-2 pl-6 text-[11px] text-slate-500">
                <span className="font-mono-num">{count} 字</span>
                <span>·</span>
                <span>約 {formatDuration(count, wpm)}</span>
              </div>
            </div>
          );
        })}
      </div>

      {/* Footer actions & note */}
      <div className="space-y-2 border-t border-white/10 px-3 py-3">
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={onOpenRemote}
            className="flex items-center justify-center gap-1 rounded-xl bg-white/5 px-2 py-2 text-[11px] font-medium text-slate-200 ring-1 ring-white/10 transition hover:bg-white/10 hover:text-cyan-300 cursor-pointer"
          >
            <Smartphone className="h-3.5 w-3.5 text-cyan-400" />
            當遙控器
          </button>
          <button
            type="button"
            onClick={onOpenMirrorDisplay}
            className="flex items-center justify-center gap-1 rounded-xl bg-white/5 px-2 py-2 text-[11px] font-medium text-slate-200 ring-1 ring-white/10 transition hover:bg-white/10 hover:text-emerald-300 cursor-pointer"
          >
            <Monitor className="h-3.5 w-3.5 text-emerald-400" />
            當副螢幕
          </button>
        </div>
        <button
          type="button"
          onClick={handleExportBackup}
          title="打包所有講稿為 .json 檔，方便在 Safari 與桌面 PWA 之間轉移"
          className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-white/5 px-3 py-1.5 text-[11px] font-medium text-slate-300 ring-1 ring-white/10 transition hover:bg-white/10 hover:text-emerald-300 cursor-pointer"
        >
          <Download className="h-3.5 w-3.5 text-emerald-400" />
          匯出全部講稿備份 (.json)
        </button>
        <p className="px-1 text-[11px] leading-relaxed text-slate-500">
          提醒：iPad Safari 與主畫面 PWA 儲存空間彼此獨立，可用備份檔一鍵轉移講稿。
        </p>
      </div>
    </aside>
    </>
  );
};
