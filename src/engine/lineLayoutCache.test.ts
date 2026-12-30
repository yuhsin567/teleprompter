import { describe, expect, it } from 'vitest';
import {
  buildLineLayoutCacheFromMeasurements,
  createEmptyLineLayoutCache,
  findNearestTokenAtY,
  resolveInterpolatedLinePosition,
} from './lineLayoutCache';
import { computeDesiredScrollFromCache } from './scrollController';

describe('lineLayoutCache & intra-line interpolation', () => {
  const LINE_HEIGHT = 80;

  it('handles empty script and single-line edge cases cleanly', () => {
    const empty = createEmptyLineLayoutCache(LINE_HEIGHT);
    expect(resolveInterpolatedLinePosition(empty, 0)).toBeNull();
    expect(findNearestTokenAtY(empty, 100)).toBeNull();
    expect(
      computeDesiredScrollFromCache({
        cache: empty,
        cursor: 0,
        guideLinePx: 200,
        lineHeightPx: LINE_HEIGHT,
        scrollLeadLines: 0,
      })
    ).toBeNull();

    // Single-line script with 5 tokens
    const singleMeasurements = Array.from({ length: 5 }, (_, i) => ({
      tokenIndex: i,
      top: 300,
      height: 56,
    }));
    const single = buildLineLayoutCacheFromMeasurements(singleMeasurements, 5, LINE_HEIGHT);
    expect(single.lines).toHaveLength(1);
    expect(single.lines[0]).toMatchObject({
      lineIndex: 0,
      startToken: 0,
      endToken: 4,
      top: 300,
      nextLineTop: 300 + LINE_HEIGHT,
      height: 56,
    });

    const mid = resolveInterpolatedLinePosition(single, 2);
    expect(mid).not.toBeNull();
    expect(mid!.progress).toBeCloseTo(2 / 5, 5);
    expect(mid!.interpolatedTop).toBeCloseTo(300 + (2 / 5) * LINE_HEIGHT, 5);

    // Past the last token rests smoothly at nextLineTop (progress = 1)
    const end = resolveInterpolatedLinePosition(single, 5);
    expect(end).not.toBeNull();
    expect(end!.progress).toBe(1);
    expect(end!.interpolatedTop).toBe(300 + LINE_HEIGHT);
  });

  it('groups multi-line tokens accurately and interpolates continuously without staircase jumps', () => {
    // 3 visual lines of 10 tokens each: tops at 200, 280, 360
    const measurements = Array.from({ length: 30 }, (_, idx) => {
      const line = Math.floor(idx / 10);
      // Include +/- 2px micro variance on same visual line to verify tolerance grouping
      const jitter = idx % 2 === 0 ? 0 : 2;
      return {
        tokenIndex: idx,
        top: 200 + line * LINE_HEIGHT + jitter,
        height: 60,
      };
    });

    const cache = buildLineLayoutCacheFromMeasurements(measurements, 30, LINE_HEIGHT);
    expect(cache.lines).toHaveLength(3);
    expect(cache.lines[0]).toMatchObject({
      startToken: 0,
      endToken: 9,
      top: 200,
      nextLineTop: 280,
    });
    expect(cache.lines[1]).toMatchObject({
      startToken: 10,
      endToken: 19,
      top: 280,
      nextLineTop: 360,
    });
    // Last line extrapolates nextLineTop = top + lineHeightPx
    expect(cache.lines[2]).toMatchObject({
      startToken: 20,
      endToken: 29,
      top: 360,
      nextLineTop: 440,
    });

    // Verify smooth monotonic token-by-token progression with zero staircase jump across line boundaries
    const desiredList: number[] = [];
    for (let cursor = 0; cursor <= 30; cursor++) {
      const desired = computeDesiredScrollFromCache({
        cache,
        cursor,
        guideLinePx: 150,
        lineHeightPx: LINE_HEIGHT,
        scrollLeadLines: 0.5,
        maxScrollTop: 2000,
      });
      expect(desired).not.toBeNull();
      desiredList.push(desired!);
    }

    for (let i = 1; i < desiredList.length; i++) {
      const step = desiredList[i] - desiredList[i - 1];
      // Every single token step should advance by exactly 8px (80px / 10 tokens), even across token 9->10 and 19->20
      expect(step).toBeCloseTo(8, 5);
    }
  });

  it('rebuilds cleanly after container resize or typography changes and supports fast Y-lookup', () => {
    // Wide layout: 2 lines of 8 tokens each
    const wide = buildLineLayoutCacheFromMeasurements(
      Array.from({ length: 16 }, (_, idx) => ({
        tokenIndex: idx,
        top: 180 + Math.floor(idx / 8) * 70,
        height: 50,
      })),
      16,
      70
    );
    expect(wide.lines).toHaveLength(2);
    expect(findNearestTokenAtY(wide, 205)).toBe(0);
    expect(findNearestTokenAtY(wide, 275)).toBe(8);

    // Narrower / larger font layout: 4 lines of 4 tokens each with lineHeight 100px
    const narrow = buildLineLayoutCacheFromMeasurements(
      Array.from({ length: 16 }, (_, idx) => ({
        tokenIndex: idx,
        top: 180 + Math.floor(idx / 4) * 100,
        height: 72,
      })),
      16,
      100
    );
    expect(narrow.lines).toHaveLength(4);
    expect(narrow.lines[3].nextLineTop).toBe(480 + 100);
    expect(findNearestTokenAtY(narrow, 416)).toBe(8);

    const posBefore = resolveInterpolatedLinePosition(wide, 6);
    const posAfter = resolveInterpolatedLinePosition(narrow, 6);
    expect(posBefore!.line.lineIndex).toBe(0);
    expect(posAfter!.line.lineIndex).toBe(1);
    expect(posAfter!.progress).toBeCloseTo(0.5, 5);
  });
});
