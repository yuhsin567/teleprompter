import type {
  AlignmentSensitivity,
  SpeakableToken,
  SpeechResultEvent,
} from '../types/teleprompter';
import { tokenizeTranscript } from './tokenizer';

export interface AlignmentResult {
  /** New cursor index (exclusive end of matched text, i.e., next token to speak) */
  newCursor: number;
  /** Whether a confident match was found */
  matched: boolean;
  /** Number of tokens matched in the winning alignment */
  matchedTokens: number;
  /** Normalized alignment score */
  score: number;
}

/**
 * Extension options for Milestone 2 dual-track (interim/final) alignment,
 * CJK/Latin/numeric token weighting, and tiered global anchor rescue.
 */
export interface AlignmentOptions {
  interimText?: string;
  finalText?: string;
  isFinal?: boolean;
  /** Optional current miss streak to help trigger tiered global anchor rescue */
  consecutiveMisses?: number;
  /** Pre-tokenized query override (used internally by dual-track watermark helper) */
  queryTokens?: SpeakableToken[];
  weights?: {
    cjkExact?: number;
    latinExact?: number;
    numericExact?: number;
  };
}

/**
 * Mutable watermark state for dual-track ASR consumption.
 * Separates finalized anchor chunks from live unconsumed interim additions so old
 * finalized chunks never crowd out fresh interim speech or deadlock alignment.
 */
export interface DualTrackTranscriptState {
  /** Very short bridge tail (<= 3 tokens) carried from the last finalized chunk */
  tailBridgeTokens: SpeakableToken[];
  /** Number of tokens already consumed from the active interim transcript */
  consumedInterimCount: number;
  /** Normalized keys of the previous interim tokens (to handle ASR interim revisions) */
  lastInterimKeys: string[];
}

export const EXTRA_LOOKAHEAD_STEP = 40;
export const EXTRA_LOOKAHEAD_MAX = 180;
export const MAX_CONSECUTIVE_MISSES = 6;

const MAX_QUERY = 12;
const BRIDGE_TAIL_LEN = 3;
const FAR_JUMP_DELTA_THRESHOLD = 80;
const DUPLICATE_PEAK_MIN_SEPARATION = 10;
const DUPLICATE_PEAK_SCORE_MARGIN = 1.5;

export function createDualTrackTranscriptState(): DualTrackTranscriptState {
  return {
    tailBridgeTokens: [],
    consumedInterimCount: 0,
    lastInterimKeys: [],
  };
}

export function resetDualTrackTranscriptState(state: DualTrackTranscriptState): void {
  state.tailBridgeTokens = [];
  state.consumedInterimCount = 0;
  state.lastInterimKeys = [];
}

/**
 * Compute expanded forward search lookahead from consecutive miss/stagnation streak.
 */
export function computeExtraLookahead(consecutiveMisses: number): number {
  if (consecutiveMisses <= 0) return 0;
  return Math.min(EXTRA_LOOKAHEAD_MAX, consecutiveMisses * EXTRA_LOOKAHEAD_STEP);
}

/**
 * Update consecutive miss/stagnation streak after an alignment attempt.
 * Only resets to 0 when the cursor actually moves (delta !== 0).
 * A match pinned to the exact same cursor (delta === 0) increments the streak
 * so extraLookahead can keep expanding instead of deadlocking on stale context.
 */
export function nextConsecutiveMisses(
  currentMisses: number,
  prevCursor: number,
  result: AlignmentResult
): number {
  if (result.matched && result.newCursor !== prevCursor) {
    return 0;
  }
  return Math.min(MAX_CONSECUTIVE_MISSES, Math.max(0, currentMisses) + 1);
}

interface SensitivityConfig {
  lookbehind: number;
  lookahead: number;
  minScoreNear: number;
  minScoreJump: number;
  minMatchesNear: number;
  minMatchesJump: number;
  minMatchesRewind: number;
  minFarStrongMatches: number;
  minFarRawScore: number;
}

const SENSITIVITY_MAP: Record<AlignmentSensitivity, SensitivityConfig> = {
  strict: {
    lookbehind: 5,
    lookahead: 55,
    minScoreNear: 3.4,
    minScoreJump: 6.2,
    minMatchesNear: 2,
    minMatchesJump: 4,
    minMatchesRewind: 4,
    minFarStrongMatches: 6,
    minFarRawScore: 10.5,
  },
  balanced: {
    lookbehind: 8,
    lookahead: 75,
    minScoreNear: 2.8,
    minScoreJump: 5.2,
    minMatchesNear: 2,
    minMatchesJump: 3,
    minMatchesRewind: 4,
    minFarStrongMatches: 5,
    minFarRawScore: 9.0,
  },
  relaxed: {
    lookbehind: 10,
    lookahead: 100,
    minScoreNear: 2.2,
    minScoreJump: 4.2,
    minMatchesNear: 2,
    minMatchesJump: 3,
    minMatchesRewind: 3,
    minFarStrongMatches: 5,
    minFarRawScore: 9.0,
  },
};

const CJK_NUMBER_CHARS = new Set([
  '零',
  '一',
  '二',
  '兩',
  '两',
  '三',
  '四',
  '五',
  '六',
  '七',
  '八',
  '九',
  '十',
  '百',
  '千',
  '萬',
  '万',
  '點',
  '点',
]);

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

export interface TokenComparison {
  score: number;
  isMatch: boolean;
  /** Effective token weight (long English words & acronyms carry higher equivalent weight) */
  weight: number;
  /** True for exact / exact-homophone / high-confidence matches eligible for far-jump anchor gates */
  isStrong: boolean;
}

/**
 * Compute similarity score between a spoken token and a script token.
 * Returns { score, isMatch, weight, isStrong } where positive score means match.
 */
export function compareTokens(
  spoken: SpeakableToken,
  script: SpeakableToken,
  options?: AlignmentOptions
): TokenComparison {
  // Exact normalized character/word match
  if (spoken.normalized === script.normalized) {
    if (spoken.kind === 'latin') {
      const base = options?.weights?.latinExact ?? 2.0;
      const len = spoken.normalized.length;
      if (len >= 8) {
        // Long English words (e.g. Workflow, Teleprompter) carry 2-token equivalent weight
        return { score: base * 1.7, isMatch: true, weight: 2.0, isStrong: true };
      }
      if (len >= 5) {
        // Medium-long English words (e.g. WebRTC, React, Safari) carry 2-token equivalent weight
        return { score: base * 1.5, isMatch: true, weight: 2.0, isStrong: true };
      }
      if (len >= 2 && len <= 3) {
        // Common 2-3 letter acronyms (AI, SDK, API, PWA, QR) get crisp exact boost
        return { score: base * 1.25, isMatch: true, weight: 1.5, isStrong: true };
      }
      return {
        score: base,
        isMatch: true,
        weight: len === 4 ? 1.25 : 1.0,
        isStrong: true,
      };
    }

    const isNumericChar = CJK_NUMBER_CHARS.has(spoken.normalized);
    const cjkBase = isNumericChar
      ? (options?.weights?.numericExact ?? options?.weights?.cjkExact ?? 2.0)
      : (options?.weights?.cjkExact ?? 2.0);
    return { score: cjkBase, isMatch: true, weight: 1.0, isStrong: true };
  }

  // Both CJK: check homophone & loose Taiwanese Mandarin phonetic similarity
  if (spoken.kind === 'cjk' && script.kind === 'cjk') {
    if (spoken.phonetic === script.phonetic) {
      return { score: 1.75, isMatch: true, weight: 1.0, isStrong: true };
    }
    // Common spoken Mandarin number equivalents: 兩/两 <-> 二, 么 <-> 一
    const a = spoken.normalized;
    const b = script.normalized;
    if (
      ((a === '兩' || a === '两') && b === '二') ||
      (a === '二' && (b === '兩' || b === '两'))
    ) {
      return { score: 1.85, isMatch: true, weight: 1.0, isStrong: true };
    }
    if ((a === '么' && b === '一') || (a === '一' && b === '么')) {
      return { score: 1.65, isMatch: true, weight: 1.0, isStrong: true };
    }
    if (spoken.loosePhonetic === script.loosePhonetic) {
      return { score: 1.25, isMatch: true, weight: 1.0, isStrong: false };
    }
    return { score: -1.3, isMatch: false, weight: 0, isStrong: false };
  }

  // Both Latin/English words: check fuzzy edit distance or interim prefix match
  if (spoken.kind === 'latin' && script.kind === 'latin') {
    const a = spoken.normalized;
    const b = script.normalized;
    const maxLen = Math.max(a.length, b.length);
    const minLen = Math.min(a.length, b.length);

    if (maxLen >= 4) {
      const dist = levenshtein(a, b);
      const ratio = 1 - dist / maxLen;
      if (ratio >= 0.72) {
        const isLong = minLen >= 5;
        return {
          score: (isLong ? 2.4 : 1.6) * ratio,
          isMatch: true,
          weight: isLong ? 1.8 : 1.0,
          isStrong: ratio >= 0.8,
        };
      }
      // Strong prefix match (e.g. pluralization "workflows" vs "workflow" or 4+ char interim prefix)
      if ((a.startsWith(b) || b.startsWith(a)) && minLen >= 4) {
        const isLong = minLen >= 5;
        return {
          score: isLong ? 2.1 : 1.5,
          isMatch: true,
          weight: isLong ? 1.6 : 1.2,
          isStrong: isLong,
        };
      }
      // Incomplete interim English prefix (len 2..3) of a longer script word:
      // avoid harsh -1.4 penalty that stalls mixed-language sentences mid-word
      if (b.startsWith(a) && a.length < b.length) {
        if (a.length === 3 && b.length >= 5) {
          return { score: 0.9, isMatch: true, weight: 0.8, isStrong: false };
        }
        if (a.length === 2 && b.length >= 4) {
          return { score: 0.0, isMatch: false, weight: 0, isStrong: false };
        }
      }
    } else if (maxLen >= 2) {
      // Short words like AI, SDK, API, PWA, QR must match exactly (already checked above)
      return { score: -1.4, isMatch: false, weight: 0, isStrong: false };
    }
    return { score: -1.3, isMatch: false, weight: 0, isStrong: false };
  }

  // Cross-script mismatch (CJK vs Latin)
  return { score: -1.5, isMatch: false, weight: 0, isStrong: false };
}

interface CandidatePeak {
  cursor: number;
  effectiveScore: number;
  rawScore: number;
  matchedTokens: number;
  weightedMatches: number;
  strongMatches: number;
  maxStrongRun: number;
  density: number;
}

interface WindowScanResult {
  best: CandidatePeak | null;
  /** Best raw alignment peak per script column (for duplicate/repeated sentence disambiguation) */
  columnPeaks: Array<{ cursor: number; rawScore: number; strongMatches: number }>;
}

function runWindowAlignment(
  query: SpeakableToken[],
  scriptTokens: SpeakableToken[],
  windowStart: number,
  windowEnd: number,
  clampedCursor: number,
  options: AlignmentOptions | undefined,
  rescueMode: boolean
): WindowScanResult {
  const target = scriptTokens.slice(windowStart, windowEnd);
  if (query.length === 0 || target.length === 0) {
    return { best: null, columnPeaks: [] };
  }

  const m = query.length;
  const n = target.length;
  const GAP_PENALTY = -0.95;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  const matches: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  const weightedMatches: number[][] = Array.from({ length: m + 1 }, () =>
    new Array<number>(n + 1).fill(0)
  );
  const strongMatches: number[][] = Array.from({ length: m + 1 }, () =>
    new Array<number>(n + 1).fill(0)
  );
  const curStrongRun: number[][] = Array.from({ length: m + 1 }, () =>
    new Array<number>(n + 1).fill(0)
  );
  const maxStrongRun: number[][] = Array.from({ length: m + 1 }, () =>
    new Array<number>(n + 1).fill(0)
  );
  const spanLen: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));

  let best: CandidatePeak | null = null;
  const columnPeaks: Array<{ cursor: number; rawScore: number; strongMatches: number }> = [];
  const colRaw = new Float64Array(n + 1);
  const colStrong = new Float64Array(n + 1);

  // Only consider alignments ending near the tip of the spoken query (last 2 tokens)
  // so older words don't pull the cursor backward.
  const minQueryEnd = Math.max(1, m - 2);

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cmp = compareTokens(query[i - 1], target[j - 1], options);

      const diagScore = dp[i - 1][j - 1] + cmp.score;
      const upScore = dp[i - 1][j] + GAP_PENALTY;
      const leftScore = dp[i][j - 1] + GAP_PENALTY;

      let bestCell = 0;
      let cellMatches = 0;
      let cellWeighted = 0;
      let cellStrong = 0;
      let cellCurRun = 0;
      let cellMaxRun = 0;
      let cellSpan = 0;

      if (diagScore > bestCell) {
        bestCell = diagScore;
        cellMatches = matches[i - 1][j - 1] + (cmp.isMatch ? 1 : 0);
        cellWeighted = weightedMatches[i - 1][j - 1] + (cmp.isMatch ? cmp.weight : 0);
        cellStrong = strongMatches[i - 1][j - 1] + (cmp.isStrong ? cmp.weight : 0);
        cellCurRun = cmp.isStrong ? curStrongRun[i - 1][j - 1] + cmp.weight : 0;
        cellMaxRun = Math.max(maxStrongRun[i - 1][j - 1], cellCurRun);
        cellSpan = spanLen[i - 1][j - 1] + 1;
      }
      if (upScore > bestCell) {
        bestCell = upScore;
        cellMatches = matches[i - 1][j];
        cellWeighted = weightedMatches[i - 1][j];
        cellStrong = strongMatches[i - 1][j];
        cellCurRun = 0;
        cellMaxRun = maxStrongRun[i - 1][j];
        cellSpan = spanLen[i - 1][j] + 1;
      }
      if (leftScore > bestCell) {
        bestCell = leftScore;
        cellMatches = matches[i][j - 1];
        cellWeighted = weightedMatches[i][j - 1];
        cellStrong = strongMatches[i][j - 1];
        cellCurRun = 0;
        cellMaxRun = maxStrongRun[i][j - 1];
        cellSpan = spanLen[i][j - 1];
      }

      dp[i][j] = bestCell;
      matches[i][j] = cellMatches;
      weightedMatches[i][j] = cellWeighted;
      strongMatches[i][j] = cellStrong;
      curStrongRun[i][j] = cellCurRun;
      maxStrongRun[i][j] = cellMaxRun;
      spanLen[i][j] = cellSpan;

      if (cmp.isMatch && i >= minQueryEnd && bestCell > 0) {
        const candidateCursor = windowStart + j;
        const delta = candidateCursor - clampedCursor;

        if (bestCell > colRaw[j]) {
          colRaw[j] = bestCell;
          colStrong[j] = cellStrong;
        }

        // Distance bias: gentle forward reading has zero penalty;
        // rescue mode caps distance penalty so legitimate 270+ token skips are never killed arithmetically.
        let distPenalty = 0;
        if (rescueMode) {
          if (delta > 6) {
            distPenalty = Math.min(3.0, Math.log1p(delta - 6) * 0.45);
          } else if (delta < 0) {
            distPenalty = Math.abs(delta) * 0.35;
          }
        } else {
          if (delta > 6) {
            distPenalty = Math.min(4.8, (delta - 6) * 0.045);
          } else if (delta < 0) {
            distPenalty = Math.abs(delta) * 0.22;
          }
        }

        const recencyBonus = i === m ? 0.35 : 0;
        const effectiveScore = bestCell - distPenalty + recencyBonus;

        if (best === null || effectiveScore > best.effectiveScore) {
          best = {
            cursor: candidateCursor,
            effectiveScore,
            rawScore: bestCell,
            matchedTokens: cellMatches,
            weightedMatches: cellWeighted,
            strongMatches: cellStrong,
            maxStrongRun: cellMaxRun,
            density: cellSpan > 0 ? cellStrong / cellSpan : 0,
          };
        }
      }
    }
  }

  for (let j = 1; j <= n; j++) {
    if (colRaw[j] > 0) {
      columnPeaks.push({
        cursor: windowStart + j,
        rawScore: colRaw[j],
        strongMatches: colStrong[j],
      });
    }
  }

  return { best, columnPeaks };
}

function passesFarJumpGuard(peak: CandidatePeak, cfg: SensitivityConfig): boolean {
  if (peak.strongMatches < cfg.minFarStrongMatches) return false;
  if (peak.rawScore < cfg.minFarRawScore) return false;
  // Require either a solid contiguous exact/homophone run (>= 4) or dense 6+ strong match span
  const hasStrongRun = peak.maxStrongRun >= 4;
  const hasHighDensity = peak.strongMatches >= 6 && peak.density >= 0.78;
  return hasStrongRun || hasHighDensity;
}

function hasCompetingDuplicatePeak(
  winner: CandidatePeak,
  columnPeaks: ReadonlyArray<{ cursor: number; rawScore: number; strongMatches: number }>,
  cfg: SensitivityConfig
): boolean {
  const minRawForRival = Math.max(
    cfg.minFarRawScore,
    winner.rawScore - DUPLICATE_PEAK_SCORE_MARGIN
  );
  for (let i = 0; i < columnPeaks.length; i++) {
    const p = columnPeaks[i];
    if (Math.abs(p.cursor - winner.cursor) < DUPLICATE_PEAK_MIN_SEPARATION) continue;
    if (p.strongMatches >= cfg.minFarStrongMatches && p.rawScore >= minRawForRival) {
      return true;
    }
  }
  return false;
}

function resolveQueryTokens(
  spokenText: string,
  options?: AlignmentOptions
): SpeakableToken[] {
  if (options?.queryTokens && options.queryTokens.length > 0) {
    const q = options.queryTokens;
    return q.length > MAX_QUERY ? q.slice(q.length - MAX_QUERY) : q;
  }

  // When caller passes explicit dual-track finalText / interimText, prioritize fresh track over stale combined chunks
  const finalPart = options?.finalText?.trim() ?? '';
  const interimPart = options?.interimText?.trim() ?? '';
  let effectiveText = spokenText;

  if (options?.isFinal && finalPart) {
    effectiveText = interimPart ? `${finalPart} ${interimPart}` : finalPart;
  } else if (interimPart) {
    const interimTokens = tokenizeTranscript(interimPart);
    if (interimTokens.length >= 3) {
      return interimTokens.length > MAX_QUERY
        ? interimTokens.slice(interimTokens.length - MAX_QUERY)
        : interimTokens;
    }
    if (finalPart) {
      const finalTokens = tokenizeTranscript(finalPart);
      const bridge =
        finalTokens.length > BRIDGE_TAIL_LEN
          ? finalTokens.slice(finalTokens.length - BRIDGE_TAIL_LEN)
          : finalTokens;
      const merged = [...bridge, ...interimTokens];
      return merged.length > MAX_QUERY ? merged.slice(merged.length - MAX_QUERY) : merged;
    }
  }

  if (!effectiveText.trim()) return [];
  const allSpoken = tokenizeTranscript(effectiveText);
  return allSpoken.length > MAX_QUERY
    ? allSpoken.slice(allSpoken.length - MAX_QUERY)
    : allSpoken;
}

/**
 * Align the recent tail of spoken ASR text against a sliding window around `cursor`.
 * Uses Smith-Waterman local alignment with CJK/Latin/numeric weighting and tiered
 * high-confidence Global Anchor Rescue for ultra-long skips (>= 240+ tokens).
 */
export function alignSpokenText(
  scriptTokens: SpeakableToken[],
  currentCursor: number,
  spokenText: string,
  sensitivity: AlignmentSensitivity = 'balanced',
  extraLookahead = 0,
  options?: AlignmentOptions
): AlignmentResult {
  const noMatch: AlignmentResult = {
    newCursor: currentCursor,
    matched: false,
    matchedTokens: 0,
    score: 0,
  };

  if (scriptTokens.length === 0) {
    return noMatch;
  }

  const query = resolveQueryTokens(spokenText, options);
  if (query.length === 0) {
    return noMatch;
  }

  const cfg = SENSITIVITY_MAP[sensitivity];
  const clampedCursor = Math.max(0, Math.min(scriptTokens.length, currentCursor));

  // Tier 1: Local sliding window around currentCursor
  const windowStart = Math.max(0, clampedCursor - cfg.lookbehind);
  const windowEnd = Math.min(
    scriptTokens.length,
    clampedCursor + cfg.lookahead + extraLookahead
  );

  let tier1Valid: AlignmentResult | null = null;
  let tier1HadAmbiguousDuplicate = false;

  if (windowEnd > windowStart) {
    const scan1 = runWindowAlignment(
      query,
      scriptTokens,
      windowStart,
      windowEnd,
      clampedCursor,
      options,
      false
    );

    const best = scan1.best;
    if (best && best.effectiveScore > 0) {
      const delta = best.cursor - clampedCursor;
      let accepted = false;

      if (delta < 0) {
        // Rewind (host repeated earlier phrase): require strong match to prevent interim jitter
        accepted =
          best.weightedMatches >= cfg.minMatchesRewind &&
          best.rawScore >= cfg.minScoreJump;
      } else if (delta > FAR_JUMP_DELTA_THRESHOLD) {
        // Far forward jump (> 80 tokens): enforce strict high-confidence anchor & duplicate protection
        if (passesFarJumpGuard(best, cfg)) {
          // Verify no competing duplicate sentence exists anywhere forward in the script
          let allForwardPeaks = scan1.columnPeaks;
          if (windowEnd < scriptTokens.length) {
            const tailScan = runWindowAlignment(
              query,
              scriptTokens,
              Math.max(clampedCursor + 1, windowEnd - MAX_QUERY),
              scriptTokens.length,
              clampedCursor,
              options,
              true
            );
            allForwardPeaks = [...scan1.columnPeaks, ...tailScan.columnPeaks];
          }
          if (hasCompetingDuplicatePeak(best, allForwardPeaks, cfg)) {
            tier1HadAmbiguousDuplicate = true;
            accepted = false;
          } else {
            accepted = true;
          }
        }
      } else if (delta > 10) {
        // Medium forward skip (11..80 tokens): require multi-token anchor
        accepted =
          best.weightedMatches >= cfg.minMatchesJump &&
          best.rawScore >= cfg.minScoreJump;
      } else {
        // Normal forward reading (0..10 tokens ahead)
        const isEnding = best.cursor >= scriptTokens.length && delta === 1;
        accepted =
          isEnding ||
          (best.weightedMatches >= cfg.minMatchesNear &&
            best.rawScore >= cfg.minScoreNear);
      }

      if (accepted) {
        tier1Valid = {
          newCursor: best.cursor,
          matched: true,
          matchedTokens: best.matchedTokens,
          score: best.rawScore,
        };
      }
    }
  }

  // If Tier 1 found an actual cursor advance/rewind, return immediately
  if (tier1Valid && tier1Valid.newCursor !== clampedCursor) {
    return tier1Valid;
  }

  // Tier 2: Global Anchor Rescue for ultra-long skips (>= 240+ tokens)
  // Triggered only when local search couldn't move cursor AND miss/lookahead has escalated
  const shouldRunGlobalRescue =
    !tier1HadAmbiguousDuplicate &&
    windowEnd < scriptTokens.length &&
    (extraLookahead >= 80 || (options?.consecutiveMisses ?? 0) >= 2);

  if (shouldRunGlobalRescue) {
    const rescueStart = Math.min(scriptTokens.length, clampedCursor + 1);
    const scanGlobal = runWindowAlignment(
      query,
      scriptTokens,
      rescueStart,
      scriptTokens.length,
      clampedCursor,
      options,
      true
    );

    const bestGlobal = scanGlobal.best;
    if (
      bestGlobal &&
      bestGlobal.cursor - clampedCursor > FAR_JUMP_DELTA_THRESHOLD &&
      passesFarJumpGuard(bestGlobal, cfg) &&
      !hasCompetingDuplicatePeak(bestGlobal, scanGlobal.columnPeaks, cfg)
    ) {
      return {
        newCursor: bestGlobal.cursor,
        matched: true,
        matchedTokens: bestGlobal.matchedTokens,
        score: bestGlobal.rawScore,
      };
    }
  }

  // If Tier 1 matched at delta === 0 (stagnant), return it so caller's miss streak can still increment
  return tier1Valid ?? noMatch;
}

/**
 * Dual-track alignment entry point for live SpeechResultEvent streams.
 * Tracks a consumed watermark across interim revisions and keeps only a short
 * bridge tail from finalized chunks so stale finals never interfere with new speech.
 */
export function alignDualTrackTranscript(
  scriptTokens: SpeakableToken[],
  currentCursor: number,
  event: SpeechResultEvent,
  sensitivity: AlignmentSensitivity = 'balanced',
  extraLookahead = 0,
  dualState: DualTrackTranscriptState,
  options?: Omit<AlignmentOptions, 'queryTokens' | 'interimText' | 'finalText' | 'isFinal'>
): AlignmentResult {
  const finalText = event.finalTranscript.trim();
  const interimText = event.interimTranscript.trim();
  const combinedText = event.combinedTranscript.trim();

  // Track 1: Newly finalized chunk -> authoritative anchoring + reset interim watermark
  if (event.isFinal && finalText) {
    const finalTokens = tokenizeTranscript(finalText);
    const interimTokens = interimText ? tokenizeTranscript(interimText) : [];

    // Use only a tiny bridge (<= 2 tokens) when the finalized chunk is short
    const bridgeCount = finalTokens.length < 4 ? Math.min(2, dualState.tailBridgeTokens.length) : 0;
    const bridge =
      bridgeCount > 0
        ? dualState.tailBridgeTokens.slice(dualState.tailBridgeTokens.length - bridgeCount)
        : [];
    const queryTokens = [...bridge, ...finalTokens, ...interimTokens];

    const result = alignSpokenText(
      scriptTokens,
      currentCursor,
      combinedText || finalText,
      sensitivity,
      extraLookahead,
      {
        ...options,
        finalText,
        interimText,
        isFinal: true,
        queryTokens,
      }
    );

    // Advance bridge tail to the latest finalized tokens (discarding older finalized chunks)
    const tailSource = finalTokens.length > 0 ? finalTokens : dualState.tailBridgeTokens;
    dualState.tailBridgeTokens =
      tailSource.length > BRIDGE_TAIL_LEN
        ? tailSource.slice(tailSource.length - BRIDGE_TAIL_LEN)
        : [...tailSource];

    if (interimTokens.length > 0) {
      dualState.lastInterimKeys = interimTokens.map((t) => t.normalized);
      dualState.consumedInterimCount =
        result.matched && result.newCursor > currentCursor ? interimTokens.length : 0;
    } else {
      dualState.consumedInterimCount = 0;
      dualState.lastInterimKeys = [];
    }

    return result;
  }

  // Track 2: Live interim stream -> prioritize unconsumed delta + short tail bridge
  if (interimText) {
    const interimTokens = tokenizeTranscript(interimText);
    if (interimTokens.length > 0) {
      const nextKeys = interimTokens.map((t) => t.normalized);
      let commonPrefix = 0;
      const minLen = Math.min(dualState.lastInterimKeys.length, nextKeys.length);
      while (
        commonPrefix < minLen &&
        dualState.lastInterimKeys[commonPrefix] === nextKeys[commonPrefix]
      ) {
        commonPrefix += 1;
      }

      // Clamp watermark when ASR revises earlier interim characters or starts a new interim utterance
      const safeConsumed = Math.min(dualState.consumedInterimCount, commonPrefix);
      const unconsumed = interimTokens.slice(safeConsumed);

      // Build short bridge immediately preceding the unconsumed segment
      const localBridgeStart = Math.max(0, safeConsumed - BRIDGE_TAIL_LEN);
      const localBridge = interimTokens.slice(localBridgeStart, safeConsumed);
      const needFromTail = Math.max(0, BRIDGE_TAIL_LEN - localBridge.length);
      const tailBridge =
        needFromTail > 0 && dualState.tailBridgeTokens.length > 0
          ? dualState.tailBridgeTokens.slice(
              Math.max(0, dualState.tailBridgeTokens.length - needFromTail)
            )
          : [];

      const queryTokens =
        unconsumed.length > 0
          ? [...tailBridge, ...localBridge, ...unconsumed]
          : [...tailBridge, ...interimTokens.slice(Math.max(0, interimTokens.length - BRIDGE_TAIL_LEN))];

      const result = alignSpokenText(
        scriptTokens,
        currentCursor,
        combinedText || interimText,
        sensitivity,
        extraLookahead,
        {
          ...options,
          interimText,
          isFinal: false,
          queryTokens,
        }
      );

      dualState.lastInterimKeys = nextKeys;
      if (result.matched && result.newCursor > currentCursor) {
        // Advance watermark to the end of the consumed interim tokens
        dualState.consumedInterimCount = interimTokens.length;
      } else {
        dualState.consumedInterimCount = safeConsumed;
      }

      return result;
    }
  }

  // Fallback for simulator or legacy streams without separated interim/final tracks
  return alignSpokenText(
    scriptTokens,
    currentCursor,
    combinedText,
    sensitivity,
    extraLookahead,
    options
  );
}
