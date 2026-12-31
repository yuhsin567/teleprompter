import React, { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { Bookmark } from 'lucide-react';
import type { ParsedParagraph, ParsedScript } from '../types/teleprompter';
import {
  buildScriptClauseIndex,
  classifySegmentFocusTier,
  computeReadingFocusRanges,
  type FocusTier,
  type ReadingFocusRanges,
} from '../engine/readingFocus';
import type { PrompterThemeStyle } from './PrompterStageChrome';

export type { PrompterThemeStyle };

interface ParagraphBounds {
  hasWords: boolean;
  start: number;
  end: number;
}

interface PrompterParagraphProps {
  paragraph: ParsedParagraph;
  segmentTargetIndex: Map<string, number>;
  localReadEnd: number;
  localCurrentStart: number;
  localCurrentEnd: number;
  localNextStart: number;
  localNextEnd: number;
  exactCursor: number;
  dimReadText: boolean;
  theme: PrompterThemeStyle;
}

function resolveSegmentTier(
  speakableStart: number,
  speakableEnd: number,
  ranges: ReadingFocusRanges
): FocusTier {
  if (ranges.readEnd < 0) return 'upcoming';
  return classifySegmentFocusTier(speakableStart, speakableEnd, ranges);
}

const PrompterParagraph = React.memo<PrompterParagraphProps>(
  ({
    paragraph,
    segmentTargetIndex,
    localReadEnd,
    localCurrentStart,
    localCurrentEnd,
    localNextStart,
    localNextEnd,
    exactCursor,
    dimReadText,
    theme,
  }) => {
    if (paragraph.segments.length === 0) {
      return <div className="h-[0.65em]" />;
    }

    const localRanges: ReadingFocusRanges = {
      readStart: 0,
      readEnd: localReadEnd,
      currentStart: localCurrentStart,
      currentEnd: localCurrentEnd,
      nextStart: localNextStart,
      nextEnd: localNextEnd,
    };

    const segs = paragraph.segments;
    let lastSeenWordEnd = 0;

    return (
      <p className="mb-[0.6em] break-words">
        {segs.map((seg, sIdx) => {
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
            const isReadPunct =
              dimReadText &&
              localReadEnd > 0 &&
              lastSeenWordEnd > 0 &&
              lastSeenWordEnd <= localReadEnd;
            return (
              <span
                key={seg.id}
                data-jump-token={targetToken}
                className={`cursor-pointer transition-colors duration-200 ${
                  isReadPunct ? theme.readText : 'opacity-85'
                }`}
              >
                {seg.text}
              </span>
            );
          }

          const start = seg.speakableStart ?? 0;
          const end = seg.speakableEnd ?? start + 1;
          lastSeenWordEnd = end;

          const isExactCursor =
            exactCursor >= 0 && start <= exactCursor && exactCursor < end;
          const focusTier = resolveSegmentTier(start, end, localRanges);

          let segClass =
            'cursor-pointer transition-colors duration-180 hover:bg-white/10';

          if (focusTier === 'current') {
            const prevSeg = sIdx > 0 ? segs[sIdx - 1] : null;
            const nextSeg = sIdx + 1 < segs.length ? segs[sIdx + 1] : null;
            const prevIsCurrent =
              prevSeg?.kind === 'word' &&
              prevSeg.speakableStart !== undefined &&
              resolveSegmentTier(
                prevSeg.speakableStart,
                prevSeg.speakableEnd ?? prevSeg.speakableStart + 1,
                localRanges
              ) === 'current';
            const nextIsCurrent =
              nextSeg?.kind === 'word' &&
              nextSeg.speakableStart !== undefined &&
              resolveSegmentTier(
                nextSeg.speakableStart,
                nextSeg.speakableEnd ?? nextSeg.speakableStart + 1,
                localRanges
              ) === 'current';

            // Non-reflowing inset ring/shadow pill so advancing cursor never adds horizontal width (~0px reflow)
            let pillShape = `rounded-md ring-1 ring-inset ${theme.activeBorder}`;
            if (prevIsCurrent && nextIsCurrent) {
              pillShape =
                'rounded-none shadow-[inset_0_1px_0_0_var(--fp-pill-ring),inset_0_-1px_0_0_var(--fp-pill-ring)]';
            } else if (!prevIsCurrent && nextIsCurrent) {
              pillShape =
                'rounded-l-md shadow-[inset_1px_0_0_0_var(--fp-pill-ring),inset_0_1px_0_0_var(--fp-pill-ring),inset_0_-1px_0_0_var(--fp-pill-ring)]';
            } else if (prevIsCurrent && !nextIsCurrent) {
              pillShape =
                'rounded-r-md shadow-[inset_-1px_0_0_0_var(--fp-pill-ring),inset_0_1px_0_0_var(--fp-pill-ring),inset_0_-1px_0_0_var(--fp-pill-ring)]';
            }

            segClass += ` ${pillShape} ${theme.activeBg}`;
          } else if (focusTier === 'read' && dimReadText) {
            segClass += ` rounded-md ${theme.readText}`;
          } else if (focusTier === 'next') {
            segClass += ` rounded-md ${theme.nextText}`;
          } else {
            segClass += ' rounded-md';
          }

          return (
            <span
              key={seg.id}
              data-seg-id={seg.id}
              data-token-index={start}
              data-active={isExactCursor ? 'true' : 'false'}
              data-focus-tier={focusTier}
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

    const clauseIndex = useMemo(() => buildScriptClauseIndex(parsed), [parsed]);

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

    const focusRanges = useMemo(
      () => computeReadingFocusRanges(parsed, cursor, clauseIndex),
      [parsed, cursor, clauseIndex]
    );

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
        style={
          {
            maxWidth: `${contentWidth}%`,
            paddingTop: `${guideLinePosition}vh`,
            paddingBottom: '68vh',
            paddingLeft: '1.5rem',
            paddingRight: '1.5rem',
            transform: mirrorTransform || undefined,
            '--fp-pill-ring': theme.activeRingColor,
          } as React.CSSProperties
        }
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
            let localReadEnd = -1;
            let localCurrentStart = -1;
            let localCurrentEnd = -1;
            let localNextStart = -1;
            let localNextEnd = -1;
            let exactCursor = -1;

            if (bounds.hasWords) {
              if (focusRanges.readEnd >= bounds.end) {
                // Entire paragraph already read -> constant primitive props prevent re-renders
                localReadEnd = bounds.end;
                localCurrentStart = bounds.end;
                localCurrentEnd = bounds.end;
                localNextStart = bounds.end;
                localNextEnd = bounds.end;
              } else if (focusRanges.nextEnd > bounds.start) {
                // Active paragraph intersecting current phrase or next pre-read clause
                localReadEnd = Math.max(
                  bounds.start,
                  Math.min(bounds.end, focusRanges.readEnd)
                );
                localCurrentStart = Math.max(
                  bounds.start,
                  Math.min(bounds.end, focusRanges.currentStart)
                );
                localCurrentEnd = Math.max(
                  localCurrentStart,
                  Math.min(bounds.end, focusRanges.currentEnd)
                );
                localNextStart = Math.max(
                  localCurrentEnd,
                  Math.min(bounds.end, focusRanges.nextStart)
                );
                localNextEnd = Math.max(
                  localNextStart,
                  Math.min(bounds.end, focusRanges.nextEnd)
                );
                if (cursor >= bounds.start && cursor < bounds.end) {
                  exactCursor = cursor;
                }
              }
            }

            return (
              <PrompterParagraph
                key={para.index}
                paragraph={para}
                segmentTargetIndex={segmentTargetIndex}
                localReadEnd={localReadEnd}
                localCurrentStart={localCurrentStart}
                localCurrentEnd={localCurrentEnd}
                localNextStart={localNextStart}
                localNextEnd={localNextEnd}
                exactCursor={exactCursor}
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
