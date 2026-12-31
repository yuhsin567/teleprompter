import { describe, expect, it } from 'vitest';
import { parseScript } from './tokenizer';
import {
  buildScriptClauseIndex,
  classifySegmentFocusTier,
  computeReadingFocusRanges,
} from './readingFocus';

describe('readingFocus 3-tier word/phrase & next-clause focus calculation', () => {
  const SCRIPT = `## 開場引言
[微笑看鏡頭]
歡迎大家回到今天的產品發布會，接下來介紹 FlowPrompt 2026 的全新語音跟隨升級！`;

  it('computes read, current phrase, and next clause ranges cleanly across Chinese clauses and cues', () => {
    const parsed = parseScript(SCRIPT);
    const clauseIndex = buildScriptClauseIndex(parsed);

    // Two speakable clauses separated by '，'
    expect(clauseIndex.clauses).toHaveLength(2);
    const [clause0, clause1] = clauseIndex.clauses;
    expect(clause0.start).toBe(0);
    // "歡迎大家回到今天的產品發布會" = 14 CJK tokens
    expect(clause0.end).toBe(14);
    expect(clause1.start).toBe(14);

    // At cursor = 0: read is empty, current highlights 4-char opening phrase "歡迎大家", next highlights remainder of clause 0
    const r0 = computeReadingFocusRanges(parsed, 0, clauseIndex);
    expect(r0.readEnd).toBe(0);
    expect(r0.currentStart).toBe(0);
    expect(r0.currentEnd).toBe(4);
    expect(r0.nextStart).toBe(4);
    expect(r0.nextEnd).toBe(14);

    // At cursor = 11 ("發布會", 3 chars before comma): current clamps cleanly at clause0.end (14) and next illuminates clause 1!
    const rEndClause = computeReadingFocusRanges(parsed, 11, clauseIndex);
    expect(rEndClause.readEnd).toBe(11);
    expect(rEndClause.currentStart).toBe(11);
    expect(rEndClause.currentEnd).toBe(14);
    expect(rEndClause.nextStart).toBe(14);
    expect(rEndClause.nextEnd).toBeGreaterThan(14);
    expect(rEndClause.nextEnd).toBeLessThanOrEqual(clause1.end);
  });

  it('never splits multi-token numeric segments (e.g. 2026) and balances mixed CJK + English phrase lengths', () => {
    const parsed = parseScript(SCRIPT);
    const clauseIndex = buildScriptClauseIndex(parsed);

    // Locate "FlowPrompt" (1 Latin token) followed by "2026" (4 CJK tokens in 1 DisplaySegment: 二零二六)
    const flowIdx = parsed.speakableTokens.findIndex(
      (t) => t.normalized === 'flowprompt'
    );
    expect(flowIdx).toBeGreaterThan(0);

    // At "FlowPrompt", current includes "FlowPrompt" and never splits "2026" halfway
    const rFlow = computeReadingFocusRanges(parsed, flowIdx, clauseIndex);
    expect(rFlow.currentStart).toBe(flowIdx);
    // Either stops right after FlowPrompt (flowIdx + 1) or includes all 4 tokens of 2026 (flowIdx + 5), never partial!
    expect([flowIdx + 1, flowIdx + 5]).toContain(rFlow.currentEnd);

    // Directly at the start of "2026" (flowIdx + 1), current MUST cover the entire 4-token "2026" DisplaySegment
    const yearIdx = flowIdx + 1;
    const rYear = computeReadingFocusRanges(parsed, yearIdx, clauseIndex);
    expect(rYear.currentStart).toBe(yearIdx);
    expect(rYear.currentEnd).toBe(yearIdx + 4);
  });

  it('classifies DisplaySegments accurately into read, current, next, and upcoming tiers', () => {
    const parsed = parseScript('第一小節測試文字，第二小節預讀引導，第三小節尚未讀到。');
    const ranges = computeReadingFocusRanges(parsed, 5); // "試文字" (5..8) at end of clause 1

    expect(classifySegmentFocusTier(0, 1, ranges)).toBe('read');
    expect(classifySegmentFocusTier(4, 5, ranges)).toBe('read');
    expect(classifySegmentFocusTier(5, 6, ranges)).toBe('current');
    expect(classifySegmentFocusTier(7, 8, ranges)).toBe('current');
    expect(classifySegmentFocusTier(8, 9, ranges)).toBe('next'); // start of clause 2
    expect(classifySegmentFocusTier(18, 19, ranges)).toBe('upcoming'); // clause 3

    // At end of script, everything is classified as read
    const endRanges = computeReadingFocusRanges(parsed, parsed.speakableCount);
    expect(endRanges.readEnd).toBe(parsed.speakableCount);
    expect(endRanges.currentStart).toBe(endRanges.currentEnd);
    expect(endRanges.nextStart).toBe(endRanges.nextEnd);
    expect(
      classifySegmentFocusTier(
        parsed.speakableCount - 1,
        parsed.speakableCount,
        endRanges
      )
    ).toBe('read');
  });
});
