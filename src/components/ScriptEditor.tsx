import React, { useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  Clock,
  Download,
  Mic,
  QrCode,
  Sparkles,
  Type,
} from 'lucide-react';
import { useTeleprompterStore } from '../store/useTeleprompterStore';
import { parseScript } from '../engine/tokenizer';
import { ShareScriptModal } from './ShareScriptModal';

interface ScriptEditorProps {
  onStartPrompter: () => void;
}

const QUICK_CUES = ['[停頓 1 秒]', '[微笑看鏡頭]', '[切換投影片]', '[放慢語速]', '[強調重點]'];

export const ScriptEditor: React.FC<ScriptEditorProps> = ({ onStartPrompter }) => {
  const scripts = useTeleprompterStore((s) => s.scripts);
  const activeScriptId = useTeleprompterStore((s) => s.activeScriptId);
  const wpm = useTeleprompterStore((s) => s.settings.wordsPerMinute);
  const updateScript = useTeleprompterStore((s) => s.updateScript);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [shareOpen, setShareOpen] = useState(false);

  const activeDoc = useMemo(
    () => scripts.find((s) => s.id === activeScriptId) ?? scripts[0],
    [scripts, activeScriptId]
  );

  const stats = useMemo(() => {
    if (!activeDoc) {
      return { speakableCount: 0, cueCount: 0, chapterCount: 0, durationLabel: '0 秒' };
    }
    const parsed = parseScript(activeDoc.content);
    let cueCount = 0;
    for (const p of parsed.paragraphs) {
      for (const seg of p.segments) {
        if (seg.kind === 'cue') cueCount++;
      }
    }
    const totalSec = Math.round((parsed.speakableCount / Math.max(60, wpm)) * 60);
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    const durationLabel =
      mins > 0 ? `${mins} 分 ${secs.toString().padStart(2, '0')} 秒` : `${secs} 秒`;

    return {
      speakableCount: parsed.speakableCount,
      cueCount,
      chapterCount: parsed.chapters.length,
      durationLabel,
    };
  }, [activeDoc, wpm]);

  if (!activeDoc) return null;

  const insertCue = (cue: string) => {
    const el = textareaRef.current;
    if (!el) {
      updateScript(activeDoc.id, { content: `${activeDoc.content}\n${cue}` });
      return;
    }
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const before = activeDoc.content.slice(0, start);
    const after = activeDoc.content.slice(end);
    const next = `${before}${cue}${after}`;
    updateScript(activeDoc.id, { content: next });

    requestAnimationFrame(() => {
      el.focus();
      const caret = start + cue.length;
      el.setSelectionRange(caret, caret);
    });
  };

  const handleExport = () => {
    const blob = new Blob([activeDoc.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(activeDoc.title || 'script').replace(/[\\/:*?"<>|]/g, '_')}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <main className="flex h-full flex-1 flex-col bg-[#0a0c10]">
      {/* Top toolbar */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-6 py-4">
        <div className="min-w-0 flex-1">
          <input
            type="text"
            value={activeDoc.title}
            onChange={(e) => updateScript(activeDoc.id, { title: e.target.value })}
            placeholder="輸入講稿標題…"
            className="w-full bg-transparent text-xl font-bold text-white outline-none placeholder:text-slate-600"
          />
          <div className="mt-1 flex flex-wrap items-center gap-4 text-xs text-slate-400">
            <span className="flex items-center gap-1.5">
              <Type className="h-3.5 w-3.5 text-cyan-400" />
              <span className="font-mono-num text-slate-200">{stats.speakableCount}</span> 可朗讀字詞
            </span>
            <span className="flex items-center gap-1.5">
              <Clock className="h-3.5 w-3.5 text-emerald-400" />
              預估講時 <span className="font-mono-num text-slate-200">{stats.durationLabel}</span>
            </span>
            {stats.chapterCount > 0 && (
              <span className="flex items-center gap-1.5 text-cyan-300/90">
                <Bookmark className="h-3.5 w-3.5" />
                {stats.chapterCount} 個段落書籤
              </span>
            )}
            {stats.cueCount > 0 && (
              <span className="flex items-center gap-1.5 text-amber-300/90">
                <Sparkles className="h-3.5 w-3.5" />
                {stats.cueCount} 個舞台提示（語音比對自動略過）
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShareOpen(true)}
            title="產生 QR Code 或連結傳送給 iPad"
            className="flex items-center gap-1.5 rounded-xl bg-emerald-500/15 px-3.5 py-2.5 text-xs font-medium text-emerald-300 ring-1 ring-emerald-400/30 transition hover:bg-emerald-500/25 cursor-pointer"
          >
            <QrCode className="h-4 w-4" />
            傳送到 iPad
          </button>

          <button
            type="button"
            onClick={handleExport}
            className="flex items-center gap-1.5 rounded-xl bg-white/5 px-3.5 py-2.5 text-xs font-medium text-slate-300 ring-1 ring-white/10 transition hover:bg-white/10 cursor-pointer"
          >
            <Download className="h-4 w-4" />
            匯出 .txt
          </button>

          <button
            type="button"
            onClick={onStartPrompter}
            disabled={stats.speakableCount === 0}
            className="flex items-center gap-2 rounded-xl bg-gradient-to-r from-cyan-400 to-emerald-400 px-5 py-2.5 text-sm font-bold text-slate-950 shadow-lg shadow-cyan-500/25 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
          >
            <Mic className="h-4 w-4" />
            進入語音提詞模式
          </button>
        </div>
      </header>

      {/* Cue & Chapter helper strip */}
      <div className="flex flex-wrap items-center gap-2 border-b border-white/5 bg-[#0e1117]/70 px-6 py-2.5">
        <span className="text-[11px] font-medium text-slate-400">快速插入：</span>
        <button
          type="button"
          onClick={() => insertCue('\n## 新段落標題\n')}
          className="rounded-md bg-cyan-500/15 px-2 py-1 text-[11px] font-medium text-cyan-300 ring-1 ring-cyan-400/30 transition hover:bg-cyan-500/25 cursor-pointer"
        >
          ## 段落書籤
        </button>
        {QUICK_CUES.map((cue) => (
          <button
            key={cue}
            type="button"
            onClick={() => insertCue(cue)}
            className="rounded-md bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-300 ring-1 ring-amber-500/25 transition hover:bg-amber-500/20 cursor-pointer"
          >
            {cue}
          </button>
        ))}
        <span className="ml-auto hidden text-[11px] text-slate-500 xl:inline">
          <code className="rounded bg-white/5 px-1 text-cyan-300">## 標題</code> 可設為 NG 跳段書籤，
          <code className="ml-1 rounded bg-white/5 px-1 text-amber-300">[...]</code> 會自動略過比對
        </span>
      </div>

      {/* Main editor canvas */}
      <div className="relative flex-1 overflow-hidden">
        <textarea
          ref={textareaRef}
          value={activeDoc.content}
          onChange={(e) => updateScript(activeDoc.id, { content: e.target.value })}
          placeholder="在這裡貼上或撰寫你的主持講稿…&#10;&#10;小技巧：&#10;1. 支援繁體中文、中英夾雜與數字（如 2026、AI Workflow）。&#10;2. 用 [停頓] 或 【微笑】 寫給自己的動作提醒，系統會醒目標示且語音跟隨時自動跳過。&#10;3. 準備好後點擊右上角「進入語音提詞模式」，開啟麥克風即可邊講邊跟！"
          className="h-full w-full resize-none bg-transparent px-8 py-6 text-base leading-8 text-slate-100 outline-none placeholder:text-slate-600 md:px-14 lg:text-lg lg:leading-9"
          spellCheck={false}
        />
      </div>
      <ShareScriptModal
        open={shareOpen}
        onClose={() => setShareOpen(false)}
        title={activeDoc.title}
        content={activeDoc.content}
      />
    </main>
  );
};
