import type { AlignmentSensitivity, SpeakableToken } from '../types/teleprompter';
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
 * Reserved extension options for Milestone 2 dual-track (interim/final) alignment
 * and CJK/Latin/numeric token weighting.
 */
export interface AlignmentOptions {
  interimText?: string;
  finalText?: string;
  weights?: {
    cjkExact?: number;
    latinExact?: number;
    numericExact?: number;
  };
}

export const EXTRA_LOOKAHEAD_STEP = 40;
export const EXTRA_LOOKAHEAD_MAX = 180;
export const MAX_CONSECUTIVE_MISSES = 6;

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
  },
  balanced: {
    lookbehind: 8,
    lookahead: 75,
    minScoreNear: 2.8,
    minScoreJump: 5.2,
    minMatchesNear: 2,
    minMatchesJump: 3,
    minMatchesRewind: 4,
  },
  relaxed: {
    lookbehind: 10,
    lookahead: 100,
    minScoreNear: 2.2,
    minScoreJump: 4.2,
    minMatchesNear: 2,
    minMatchesJump: 3,
    minMatchesRewind: 3,
  },
};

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

/**
 * Compute similarity score between a spoken token and a script token.
 * Returns { score, isMatch } where positive score means match.
 */
export function compareTokens(
  spoken: SpeakableToken,
  script: SpeakableToken
): { score: number; isMatch: boolean } {
  // Exact normalized character/word match
  if (spoken.normalized === script.normalized) {
    return { score: 2.0, isMatch: true };
  }

  // Both CJK: check homophone & loose Taiwanese Mandarin phonetic similarity
  if (spoken.kind === 'cjk' && script.kind === 'cjk') {
    if (spoken.phonetic === script.phonetic) {
      return { score: 1.75, isMatch: true };
    }
    // Special common number/pronunciation equivalents: 兩(liang) <-> 二(er), 么(yao) <-> 一(yi)
    if (
      (spoken.normalized === '兩' && script.normalized === '二') ||
      (spoken.normalized === '二' && script.normalized === '兩')
    ) {
      return { score: 1.6, isMatch: true };
    }
    if (spoken.loosePhonetic === script.loosePhonetic) {
      return { score: 1.25, isMatch: true };
    }
    return { score: -1.3, isMatch: false };
  }

  // Both Latin/English words: check fuzzy edit distance or prefix match
  if (spoken.kind === 'latin' && script.kind === 'latin') {
    const a = spoken.normalized;
    const b = script.normalized;
    const maxLen = Math.max(a.length, b.length);
    if (maxLen >= 4) {
      const dist = levenshtein(a, b);
      const ratio = 1 - dist / maxLen;
      if (ratio >= 0.72) {
        return { score: 1.5 * ratio, isMatch: true };
      }
      // Partial prefix match (e.g., pluralization or interim word)
      if ((a.startsWith(b) || b.startsWith(a)) && Math.min(a.length, b.length) >= 4) {
        return { score: 1.35, isMatch: true };
      }
    } else if (maxLen >= 2) {
      // Short words like AI, UI, OS must match exactly (already checked above)
      return { score: -1.4, isMatch: false };
    }
    return { score: -1.3, isMatch: false };
  }

  // Cross-script mismatch (CJK vs Latin)
  return { score: -1.5, isMatch: false };
}

/**
 * Align the recent tail of spoken ASR text against a sliding window around `cursor`.
 * Uses Smith-Waterman local alignment weighted toward the latest spoken words and cursor proximity.
 */
export function alignSpokenText(
  scriptTokens: SpeakableToken[],
  currentCursor: number,
  spokenText: string,
  sensitivity: AlignmentSensitivity = 'balanced',
  extraLookahead = 0,
  _options?: AlignmentOptions
): AlignmentResult {
  const noMatch: AlignmentResult = {
    newCursor: currentCursor,
    matched: false,
    matchedTokens: 0,
    score: 0,
  };

  if (scriptTokens.length === 0 || !spokenText.trim()) {
    return noMatch;
  }

  const allSpoken = tokenizeTranscript(spokenText);
  if (allSpoken.length === 0) {
    return noMatch;
  }

  // Focus on the most recent 12 spoken tokens so long uninterrupted speech stays locked to NOW
  const MAX_QUERY = 12;
  const query =
    allSpoken.length > MAX_QUERY ? allSpoken.slice(allSpoken.length - MAX_QUERY) : allSpoken;

  const cfg = SENSITIVITY_MAP[sensitivity];
  const clampedCursor = Math.max(0, Math.min(scriptTokens.length, currentCursor));

  // Search window around currentCursor
  const windowStart = Math.max(0, clampedCursor - cfg.lookbehind);
  const windowEnd = Math.min(
    scriptTokens.length,
    clampedCursor + cfg.lookahead + extraLookahead
  );
  const target = scriptTokens.slice(windowStart, windowEnd);

  if (target.length === 0) {
    return noMatch;
  }

  const m = query.length;
  const n = target.length;
  const GAP_PENALTY = -0.95;

  // DP tables: score[i][j] and matchCount[i][j]
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  const matches: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));

  let bestCombinedScore = -Infinity;
  let bestRawScore = 0;
  let bestMatches = 0;
  let bestEndScriptIndex = clampedCursor;

  // Only consider alignments ending near the tip of the spoken query (last 2 tokens)
  // so old words from 10 tokens ago don't pull the cursor backward.
  const minQueryEnd = Math.max(1, m - 2);

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const { score: subScore, isMatch } = compareTokens(query[i - 1], target[j - 1]);

      const diagScore = dp[i - 1][j - 1] + subScore;
      const upScore = dp[i - 1][j] + GAP_PENALTY;
      const leftScore = dp[i][j - 1] + GAP_PENALTY;

      let bestCell = 0;
      let cellMatches = 0;

      if (diagScore > bestCell) {
        bestCell = diagScore;
        cellMatches = matches[i - 1][j - 1] + (isMatch ? 1 : 0);
      }
      if (upScore > bestCell) {
        bestCell = upScore;
        cellMatches = matches[i - 1][j];
      }
      if (leftScore > bestCell) {
        bestCell = leftScore;
        cellMatches = matches[i][j - 1];
      }

      dp[i][j] = bestCell;
      matches[i][j] = cellMatches;

      // Candidate ending position if we matched at this cell and we're at the spoken tail
      if (isMatch && i >= minQueryEnd && bestCell > 0) {
        const candidateCursor = windowStart + j; // exclusive index right after matched token
        const delta = candidateCursor - clampedCursor;

        // Distance bias: gentle forward reading has zero penalty; large skips and rewinds need stronger evidence
        let distPenalty = 0;
        if (delta > 6) {
          distPenalty = (delta - 6) * 0.045;
        } else if (delta < 0) {
          distPenalty = Math.abs(delta) * 0.22;
        }

        // Slight bonus for matching the very latest spoken word (i === m)
        const recencyBonus = i === m ? 0.35 : 0;

        const effectiveScore = bestCell - distPenalty + recencyBonus;

        if (effectiveScore > bestCombinedScore) {
          bestCombinedScore = effectiveScore;
          bestRawScore = bestCell;
          bestMatches = cellMatches;
          bestEndScriptIndex = candidateCursor;
        }
      }
    }
  }

  if (bestCombinedScore <= 0) {
    return noMatch;
  }

  const delta = bestEndScriptIndex - clampedCursor;

  // Validate against confidence thresholds depending on movement type
  if (delta < 0) {
    // Rewind (host repeated earlier phrase): require strong match to prevent interim jitter
    if (bestMatches < cfg.minMatchesRewind || bestRawScore < cfg.minScoreJump) {
      return noMatch;
    }
  } else if (delta > 10) {
    // Forward jump (host skipped lines): require multi-token anchor
    if (bestMatches < cfg.minMatchesJump || bestRawScore < cfg.minScoreJump) {
      return noMatch;
    }
  } else {
    // Normal forward reading (0..10 tokens ahead)
    // Special case: if we are at the very last token of the script, allow 1 exact match to finish cleanly
    const isEnding = bestEndScriptIndex >= scriptTokens.length && delta === 1;
    if (!isEnding && (bestMatches < cfg.minMatchesNear || bestRawScore < cfg.minScoreNear)) {
      return noMatch;
    }
  }

  return {
    newCursor: bestEndScriptIndex,
    matched: true,
    matchedTokens: bestMatches,
    score: bestRawScore,
  };
}
