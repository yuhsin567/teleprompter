import React, { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { Bookmark } from 'lucide-react';
import type { ParsedParagraph, ParsedScript } from '../types/teleprompter';

export interface PrompterThemeStyle {
  bg: string;
  text: string;
  readText: string;
  activeBg: string;
}

interface ParagraphBounds {
  hasWords: boolean;
  start: number;
  end: number;
}

interface PrompterParagraphProps {
  paragraph: ParsedParagraph;
  segmentTargetIndex: Map<string, number>;
  localCursor: number;
  dimReadText: boolean;
  theme: PrompterThemeStyle;
}

const PrompterParagraph = React.memo<PrompterParagraphProps>(
  ({ paragraph, segmentTargetIndex, localCursor, dimReadText, theme }) => {
    if (paragraph.segments.length === 0) {
      return <div className="h-[0.65em]" />;
    }

    return (
      <p className="mb-[0.6em] break-words">
        {paragraph.segments.map((seg) => {
          const targetToken = segmentTargetIndex.get(seg.id) ?? 0;

          if (seg.kind === 'chapter') {
            return (
              <span
                key={seg.id}
                data-jump-token={targetToken}
                title="點擊從此段落開頭繼續跟隨"
                className="my-2 inline-flex cursor-pointer items-center gap-2 rounded-xl border border-cyan-400/35 bg-cyan-500/15 px-3 py-1 align-middle text-[0.55em] font-bold tracking-normal text-cyan-300 transition hover:bg-cyan-500/25"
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
                data-jump-token={targetToken}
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
                data-jump-token={targetToken}
                className="cursor-pointer opacity-85"
              >
                {seg.text}
              </span>
            );
          }

          const start = seg.speakableStart ?? 0;
          const end = seg.speakableEnd ?? start + 1;
          const isRead = end <= localCursor;
          const isCurrent = start <= localCursor && localCursor < end;
          const isNextFew = start > localCursor && start <= localCursor + 2;

          let segClass =
            'cursor-pointer rounded-md transition-colors duration-200 hover:bg-white/10';
          if (isCurrent) {
            segClass += ` px-0.5 ${theme.activeBg}`;
          } else if (isRead && dimReadText) {
            segClass += ` ${theme.readText}`;
          } else if (isNextFew) {
            segClass += ' text-white';
          }

          return (
            <span
              key={seg.id}
              data-seg-id={seg.id}
              data-token-index={start}
              data-active={isCurrent ? 'true' : 'false'}
              title="點擊從這裡繼續跟隨"
              className={segClass}
            >
              {seg.text}
            </span>
          );
        })}
      </p>
    );
  }
);

PrompterParagraph.displayName = 'PrompterParagraph';

export interface PrompterScriptContentProps {
  parsed: ParsedScript;
  segmentTargetIndex: Map<string, number>;
  cursor: number;
  dimReadText: boolean;
  theme: PrompterThemeStyle;
  fontSize: number;
  lineHeight: number;
  contentWidth: number;
  guideLinePosition: number;
  mirrorTransform: string;
  segRefs: React.MutableRefObject<Map<string, HTMLSpanElement>>;
  onJumpToToken: (tokenIndex: number) => void;
}

export const PrompterScriptContent = React.memo<PrompterScriptContentProps>(
  ({
    parsed,
    segmentTargetIndex,
    cursor,
    dimReadText,
    theme,
    fontSize,
    lineHeight,
    contentWidth,
    guideLinePosition,
    mirrorTransform,
    segRefs,
    onJumpToToken,
  }) => {
    const contentRef = useRef<HTMLDivElement>(null);

    // Precompute token bounds per paragraph so only the 1-2 active paragraphs re-render on cursor movement
    const paragraphBounds = useMemo<ParagraphBounds[]>(() => {
      return parsed.paragraphs.map((para) => {
        let minStart = Infinity;
        let maxEnd = -1;
        for (const seg of para.segments) {
          if (seg.kind === 'word' && seg.speakableStart !== undefined) {
            const start = seg.speakableStart;
            const end = seg.speakableEnd ?? start + 1;
            if (start < minStart) minStart = start;
            if (end > maxEnd) maxEnd = end;
          }
        }
        if (maxEnd === -1) {
          return { hasWords: false, start: 0, end: 0 };
        }
        return { hasWords: true, start: minStart, end: maxEnd };
      });
    }, [parsed]);

    // Populate segment ref map once per parsed script change (zero per-token inline ref churn)
    useLayoutEffect(() => {
      const root = contentRef.current;
      const map = segRefs.current;
      map.clear();
      if (!root) return;
      const nodes = root.querySelectorAll<HTMLSpanElement>('[data-seg-id]');
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        const segId = node.dataset.segId;
        if (segId) {
          map.set(segId, node);
        }
      }
      return () => {
        map.clear();
      };
    }, [parsed, segRefs]);

    // Delegated click handler (zero per-token inline onClick closures)
    const handleClick = useCallback(
      (e: React.MouseEvent<HTMLDivElement>) => {
        const target = (e.target as HTMLElement | null)?.closest<HTMLElement>(
          '[data-token-index], [data-jump-token]'
        );
        if (!target) return;
        const raw = target.dataset.tokenIndex ?? target.dataset.jumpToken;
        if (raw === undefined) return;
        const idx = Number(raw);
        if (!Number.isNaN(idx)) {
          onJumpToToken(idx);
        }
      },
      [onJumpToToken]
    );

    return (
      <div
        ref={contentRef}
        onClick={handleClick}
        className="mx-auto transition-[max-width] duration-200"
        style={{
          maxWidth: `${contentWidth}%`,
          paddingTop: `${guideLinePosition}vh`,
          paddingBottom: '68vh',
          paddingLeft: '1.5rem',
          paddingRight: '1.5rem',
          transform: mirrorTransform || undefined,
        }}
      >
        <div
          className={`font-medium tracking-wide ${theme.text}`}
          style={{
            fontSize: `${fontSize}px`,
            lineHeight,
          }}
        >
          {parsed.paragraphs.map((para, idx) => {
            const bounds = paragraphBounds[idx];
            let localCursor = -10;
            if (bounds.hasWords) {
              if (cursor >= bounds.end) {
                localCursor = bounds.end;
              } else if (cursor < bounds.start - 2) {
                localCursor = -10;
              } else {
                localCursor = cursor;
              }
            }

            return (
              <PrompterParagraph
                key={para.index}
                paragraph={para}
                segmentTargetIndex={segmentTargetIndex}
                localCursor={localCursor}
                dimReadText={dimReadText}
                theme={theme}
              />
            );
          })}
        </div>
      </div>
    );
  }
);

PrompterScriptContent.displayName = 'PrompterScriptContent';
