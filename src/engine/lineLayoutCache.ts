import type { SpeakableToken } from '../types/teleprompter';

/**
 * Cached geometry for a single rendered visual line in the teleprompter stage.
 */
export interface VisualLineMetrics {
  /** Zero-based visual line index */
  lineIndex: number;
  /** Inclusive first speakable token index on this visual line */
  startToken: number;
  /** Inclusive last speakable token index on this visual line */
  endToken: number;
  /** Vertical offset (px) of this visual line relative to the scroll container */
  top: number;
  /** Vertical offset (px) of the next visual line (or `top + lineHeightPx` for the last line) */
  nextLineTop: number;
  /** Representative rendered height (px) of elements on this visual line */
  height: number;
}

/**
 * Precomputed visual line cache to eliminate per-frame DOM layout reads inside rAF loops.
 */
export interface LineLayoutCache {
  lines: VisualLineMetrics[];
  /** O(1) lookup from speakable token index -> index in `lines` (-1 if unavailable) */
  tokenToLine: Int32Array;
  tokenCount: number;
  lineHeightPx: number;
}

export interface TokenLayoutMeasurement {
  tokenIndex: number;
  top: number;
  height: number;
}

export interface InterpolatedLinePosition {
  line: VisualLineMetrics;
  /** Normalized intra-line progress in [0, 1] */
  progress: number;
  /** Continuous vertical position (px) interpolated between `line.top` and `line.nextLineTop` */
  interpolatedTop: number;
}

/**
 * Compute an element's vertical offset relative to an ancestor container,
 * independent of CSS scale/mirror transforms.
 * Intended to be called ONLY during cache rebuilds (layout/resize/font changes),
 * never inside 60/120fps rAF loops.
 */
export function getRelativeOffsetTop(el: HTMLElement, ancestor: HTMLElement): number {
  let top = 0;
  let node: HTMLElement | null = el;
  while (node && node !== ancestor) {
    top += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  return top;
}

export function createEmptyLineLayoutCache(lineHeightPx = 0): LineLayoutCache {
  return {
    lines: [],
    tokenToLine: new Int32Array(0),
    tokenCount: 0,
    lineHeightPx: Math.max(0, lineHeightPx),
  };
}

/**
 * Pure builder that groups ordered token vertical measurements into visual lines
 * and populates O(1) token-to-line lookup indices.
 */
export function buildLineLayoutCacheFromMeasurements(
  measurements: ReadonlyArray<TokenLayoutMeasurement>,
  tokenCount: number,
  lineHeightPx: number
): LineLayoutCache {
  const safeTokenCount = Math.max(0, tokenCount);
  const safeLineHeight = Math.max(1, lineHeightPx || 1);
  const tokenToLine = new Int32Array(safeTokenCount).fill(-1);

  if (safeTokenCount === 0 || measurements.length === 0) {
    return {
      lines: [],
      tokenToLine,
      tokenCount: safeTokenCount,
      lineHeightPx: safeLineHeight,
    };
  }

  // Tolerance absorbs minor inline baseline/highlight padding variance within the same visual line
  const lineTolerancePx = Math.max(4, safeLineHeight * 0.35);

  const lines: VisualLineMetrics[] = [];
  let current: VisualLineMetrics | null = null;

  for (let i = 0; i < measurements.length; i++) {
    const m = measurements[i];
    if (m.tokenIndex < 0 || m.tokenIndex >= safeTokenCount) continue;
    const safeHeight = Math.max(1, m.height || safeLineHeight);

    if (
      current === null ||
      Math.abs(m.top - current.top) > lineTolerancePx
    ) {
      current = {
        lineIndex: lines.length,
        startToken: m.tokenIndex,
        endToken: m.tokenIndex,
        top: m.top,
        nextLineTop: m.top + safeLineHeight,
        height: safeHeight,
      };
      lines.push(current);
    } else {
      if (m.tokenIndex < current.startToken) current.startToken = m.tokenIndex;
      if (m.tokenIndex > current.endToken) current.endToken = m.tokenIndex;
      if (safeHeight > current.height) current.height = safeHeight;
    }
  }

  // Compute nextLineTop for every line; last line uses top + lineHeightPx
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i < lines.length - 1) {
      const nextTop = lines[i + 1].top;
      line.nextLineTop =
        nextTop > line.top ? nextTop : line.top + Math.max(safeLineHeight, line.height);
    } else {
      line.nextLineTop = line.top + safeLineHeight;
    }

    for (let t = line.startToken; t <= line.endToken; t++) {
      tokenToLine[t] = i;
    }
  }

  // Fill any unmeasured gaps with the nearest valid line index for safe O(1) lookup
  if (lines.length > 0) {
    let lastValid = 0;
    for (let t = 0; t < safeTokenCount; t++) {
      if (tokenToLine[t] !== -1) {
        lastValid = tokenToLine[t];
      } else {
        tokenToLine[t] = lastValid;
      }
    }
  }

  return {
    lines,
    tokenToLine,
    tokenCount: safeTokenCount,
    lineHeightPx: safeLineHeight,
  };
}

/**
 * Build a visual line cache by reading DOM geometry once per unique rendered word segment.
 */
export function buildLineLayoutCache(
  tokens: ReadonlyArray<SpeakableToken>,
  segRefs: ReadonlyMap<string, HTMLSpanElement>,
  container: HTMLElement | null,
  lineHeightPx: number
): LineLayoutCache {
  if (!container || tokens.length === 0 || segRefs.size === 0) {
    return createEmptyLineLayoutCache(lineHeightPx);
  }

  const measurements: TokenLayoutMeasurement[] = [];
  const segmentMetrics = new Map<string, { top: number; height: number }>();

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    let geom = segmentMetrics.get(token.segmentId);
    if (!geom) {
      const el = segRefs.get(token.segmentId);
      if (!el) continue;
      geom = {
        top: getRelativeOffsetTop(el, container),
        height: el.offsetHeight || lineHeightPx,
      };
      segmentMetrics.set(token.segmentId, geom);
    }

    measurements.push({
      tokenIndex: token.index,
      top: geom.top,
      height: geom.height,
    });
  }

  return buildLineLayoutCacheFromMeasurements(
    measurements,
    tokens.length,
    lineHeightPx
  );
}

/**
 * Compute continuous intra-line vertical position for a given speakable token cursor.
 * Returns `null` when the cache is empty (allowing caller fallback).
 */
export function resolveInterpolatedLinePosition(
  cache: LineLayoutCache,
  cursor: number
): InterpolatedLinePosition | null {
  if (cache.lines.length === 0 || cache.tokenCount === 0) {
    return null;
  }

  // When cursor has passed the final token, rest smoothly at the end of the last line (progress = 1)
  if (cursor >= cache.tokenCount) {
    const lastLine = cache.lines[cache.lines.length - 1];
    return {
      line: lastLine,
      progress: 1,
      interpolatedTop: lastLine.nextLineTop,
    };
  }

  const clampedIdx = Math.max(0, Math.min(cache.tokenCount - 1, Math.floor(cursor)));
  const lineIdx = cache.tokenToLine[clampedIdx];
  const line = cache.lines[lineIdx >= 0 ? lineIdx : 0];
  if (!line) return null;

  const span = Math.max(1, line.endToken - line.startToken + 1);
  const rawProgress = (clampedIdx - line.startToken) / span;
  const progress = Math.max(0, Math.min(1, rawProgress));
  const interpolatedTop = line.top + progress * (line.nextLineTop - line.top);

  return {
    line,
    progress,
    interpolatedTop,
  };
}

/**
 * Fast cached lookup for the token closest to a target vertical coordinate (e.g. guide line
 * after manual wheel/touch momentum stops), avoiding full DOM offset scans when cache is warm.
 */
export function findNearestTokenAtY(
  cache: LineLayoutCache,
  targetY: number
): number | null {
  if (cache.lines.length === 0 || cache.tokenCount === 0) {
    return null;
  }

  let bestLine = cache.lines[0];
  let bestDist = Infinity;

  for (let i = 0; i < cache.lines.length; i++) {
    const line = cache.lines[i];
    const centerY = line.top + line.height * 0.5;
    const dist = Math.abs(centerY - targetY);
    if (dist < bestDist) {
      bestDist = dist;
      bestLine = line;
    }
  }

  return bestLine.startToken;
}
