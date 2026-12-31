import type { ParsedScript } from '../types/teleprompter';

export type FocusTier = 'read' | 'current' | 'next' | 'upcoming';

export interface ClauseRange {
  readonly start: number;
  readonly end: number;
}

export interface WordSegmentSpan {
  readonly start: number;
  readonly end: number;
}

export interface ScriptClauseIndex {
  readonly speakableCount: number;
  readonly clauses: ReadonlyArray<ClauseRange>;
  /** End speakable index for each speakable token's owning DisplaySegment (prevents splitting multi-token numbers) */
  readonly tokenSegmentEnd: Int32Array;
}

export interface ReadingFocusRanges {
  /** Inclusive start of read text (always 0) */
  readonly readStart: number;
  /** Exclusive end of read text (`clampedCursor`) */
  readonly readEnd: number;
  /** Inclusive start of current focal word/phrase (`clampedCursor`) */
  readonly currentStart: number;
  /** Exclusive end of current focal word/phrase */
  readonly currentEnd: number;
  /** Inclusive start of next pre-read clause (`currentEnd`) */
  readonly nextStart: number;
  /** Exclusive end of next pre-read clause */
  readonly nextEnd: number;
}

/** Target visual weight for current focal word/phrase (CJK char = 1, Latin word = 2 -> ~3-4 CJK chars or 1-2 English words) */
export const CURRENT_FOCUS_UNIT_BUDGET = 4;
/** Maximum speakable tokens highlighted in the next pre-read clause */
export const MAX_NEXT_CLAUSE_TOKENS = 10;

const CLAUSE_DELIMITER_RE = /[，,、。！？!?；;：:…—–\n]/;

/**
 * Precompute speakable clause boundaries ("小節") and multi-token segment spans once per parsed script.
 * Clauses split on punctuation delimiters (`，。、！？；：…`), stage cues (`[...]`), chapters (`##`), and paragraph breaks.
 */
export function buildScriptClauseIndex(parsed: ParsedScript): ScriptClauseIndex {
  const count = parsed.speakableCount;
  const clauses: ClauseRange[] = [];
  const tokenSegmentEnd = new Int32Array(count);

  for (let i = 0; i < count; i++) {
    tokenSegmentEnd[i] = i + 1;
  }

  for (const para of parsed.paragraphs) {
    let clauseStart: number | null = null;
    let clauseEnd = 0;

    const flushClause = () => {
      if (clauseStart !== null && clauseEnd > clauseStart) {
        clauses.push({ start: clauseStart, end: clauseEnd });
      }
      clauseStart = null;
    };

    for (const seg of para.segments) {
      if (seg.kind === 'word' && seg.speakableStart !== undefined) {
        const start = seg.speakableStart;
        const end = seg.speakableEnd ?? start + 1;
        for (let t = start; t < end && t < count; t++) {
          tokenSegmentEnd[t] = end;
        }
        if (clauseStart === null) {
          clauseStart = start;
        }
        clauseEnd = end;
      } else if (
        seg.kind === 'chapter' ||
        seg.kind === 'cue' ||
        (seg.kind === 'punct' && CLAUSE_DELIMITER_RE.test(seg.text))
      ) {
        flushClause();
      }
    }

    flushClause();
  }

  return {
    speakableCount: count,
    clauses,
    tokenSegmentEnd,
  };
}

function findClauseIndexContaining(
  clauses: ReadonlyArray<ClauseRange>,
  tokenIndex: number
): number {
  let lo = 0;
  let hi = clauses.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = clauses[mid];
    if (tokenIndex < c.start) {
      hi = mid - 1;
    } else if (tokenIndex >= c.end) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

/**
 * Pure calculator for 3-tier word/phrase-level reading focus intervals:
 * 1. `read`: `[0, readEnd)` — low-contrast soft fade before `cursor`.
 * 2. `current`: `[currentStart, currentEnd)` — bright focal word/short-phrase starting at `cursor`
 *    (bounded by clause boundary, never splitting a multi-token number/word segment).
 * 3. `next`: `[nextStart, nextEnd)` — subtle pre-read brightening for the next 1 clause/sub-clause.
 */
export function computeReadingFocusRanges(
  parsed: ParsedScript,
  cursor: number,
  precomputedIndex?: ScriptClauseIndex
): ReadingFocusRanges {
  const total = parsed.speakableCount;
  if (total <= 0) {
    return {
      readStart: 0,
      readEnd: 0,
      currentStart: 0,
      currentEnd: 0,
      nextStart: 0,
      nextEnd: 0,
    };
  }

  const clamped = Math.max(0, Math.min(total, Math.floor(cursor)));
  if (clamped >= total) {
    return {
      readStart: 0,
      readEnd: total,
      currentStart: total,
      currentEnd: total,
      nextStart: total,
      nextEnd: total,
    };
  }

  const index =
    precomputedIndex && precomputedIndex.speakableCount === total
      ? precomputedIndex
      : buildScriptClauseIndex(parsed);

  const clauseIdx = findClauseIndexContaining(index.clauses, clamped);
  const activeClause: ClauseRange =
    clauseIdx >= 0
      ? index.clauses[clauseIdx]
      : { start: clamped, end: Math.min(total, clamped + CURRENT_FOCUS_UNIT_BUDGET) };

  // 1. Compute `currentEnd` within `activeClause` using CJK=1 / Latin=2 visual unit budget
  let units = 0;
  let currentEnd = clamped;
  const minSegEnd = Math.min(total, index.tokenSegmentEnd[clamped] ?? clamped + 1);

  while (currentEnd < activeClause.end && currentEnd < total) {
    const tok = parsed.speakableTokens[currentEnd];
    const segEnd = Math.min(
      activeClause.end,
      Math.max(currentEnd + 1, index.tokenSegmentEnd[currentEnd] ?? currentEnd + 1)
    );
    const segTokenSpan = segEnd - currentEnd;
    const unitCost =
      tok?.kind === 'latin' ? 2 : Math.max(1, segTokenSpan);

    if (currentEnd > clamped && units + unitCost > CURRENT_FOCUS_UNIT_BUDGET) {
      break;
    }

    units += unitCost;
    currentEnd = segEnd;
    if (units >= CURRENT_FOCUS_UNIT_BUDGET) {
      break;
    }
  }

  // Never split a single DisplaySegment (e.g. "2026" or "100%")
  if (currentEnd < minSegEnd) {
    currentEnd = minSegEnd;
  }

  // 2. Compute `nextEnd` (next 1 clause / sub-clause pre-read guide, capped to MAX_NEXT_CLAUSE_TOKENS)
  const nextStart = currentEnd;
  let nextEnd = nextStart;

  if (nextStart < total) {
    const remainingInActiveClause = activeClause.end - nextStart;
    if (remainingInActiveClause >= 3) {
      // Plenty of tokens remain in the active clause: guide through the rest of this clause
      nextEnd = Math.min(activeClause.end, nextStart + MAX_NEXT_CLAUSE_TOKENS);
    } else {
      // At or near end of active clause: illuminate into the immediately following clause ("下一小節")
      const followingClause =
        clauseIdx >= 0 && clauseIdx + 1 < index.clauses.length
          ? index.clauses[clauseIdx + 1]
          : null;
      const targetClauseEnd = followingClause
        ? followingClause.end
        : Math.min(total, nextStart + MAX_NEXT_CLAUSE_TOKENS);
      nextEnd = Math.min(targetClauseEnd, nextStart + MAX_NEXT_CLAUSE_TOKENS);
    }

    // Complete any multi-token DisplaySegment at the tail of `next`
    if (nextEnd > nextStart && nextEnd < total) {
      const lastNextToken = nextEnd - 1;
      const segEnd = index.tokenSegmentEnd[lastNextToken] ?? nextEnd;
      if (segEnd > nextEnd) {
        nextEnd = Math.min(total, segEnd);
      }
    }
  }

  return {
    readStart: 0,
    readEnd: clamped,
    currentStart: clamped,
    currentEnd,
    nextStart,
    nextEnd,
  };
}

/**
 * Classify a speakable word `DisplaySegment` (`[speakableStart, speakableEnd)`) into
 * one of the 4 display tiers (`'read' | 'current' | 'next' | 'upcoming'`).
 */
export function classifySegmentFocusTier(
  speakableStart: number,
  speakableEnd: number,
  ranges: Readonly<ReadingFocusRanges>
): FocusTier {
  if (speakableEnd <= ranges.readEnd) {
    return 'read';
  }
  if (speakableStart < ranges.currentEnd && speakableEnd > ranges.currentStart) {
    return 'current';
  }
  if (speakableStart < ranges.nextEnd && speakableEnd > ranges.nextStart) {
    return 'next';
  }
  return 'upcoming';
}
