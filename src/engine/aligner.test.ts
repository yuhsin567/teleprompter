import { describe, expect, it } from 'vitest';
import { parseScript } from './tokenizer';
import { alignSpokenText } from './aligner';

const SAMPLE = `[微笑看鏡頭]
哈囉大家好，歡迎回到今天的科技頻道！
今天我們要來聊聊 2026 年最受矚目的 AI 工具與 Workflow 設計。
【停頓 1 秒】
像我現在錄影用的這套提詞機，它會即時聆聽我的聲音，我講到哪裡，畫面就自動跟到哪裡。`;

describe('parseScript & alignSpokenText', () => {
  it('excludes stage cues [...] and 【...】 from speakable tokens', () => {
    const parsed = parseScript(SAMPLE);
    const joined = parsed.speakableTokens.map((t) => t.normalized).join('');
    expect(joined).not.toContain('微笑');
    expect(joined).not.toContain('停頓');
    expect(joined.startsWith('哈囉大家好')).toBe(true);
  });

  it('tracks incremental interim Traditional Chinese speech accurately', () => {
    const parsed = parseScript(SAMPLE);
    let cursor = 0;

    const r1 = alignSpokenText(parsed.speakableTokens, cursor, '哈囉大家');
    expect(r1.matched).toBe(true);
    expect(r1.newCursor).toBe(4);
    cursor = r1.newCursor;

    const r2 = alignSpokenText(
      parsed.speakableTokens,
      cursor,
      '哈囉大家好歡迎回到今天的科技頻道'
    );
    expect(r2.matched).toBe(true);
    expect(r2.newCursor).toBe(16);
  });

  it('matches spoken Chinese digits against Arabic digits and mixed English words', () => {
    const parsed = parseScript(SAMPLE);
    // Start around "今天我們要來聊聊..." (index 16)
    const startCursor = 16;

    const r = alignSpokenText(
      parsed.speakableTokens,
      startCursor,
      '今天我們要來聊聊二零二六年最受矚目的AI工具跟workflows設計'
    );
    expect(r.matched).toBe(true);
    const endToken = parsed.speakableTokens[r.newCursor - 1];
    expect(endToken.normalized).toBe('計');
  });

  it('tolerates homophones (提詞機 -> 題辭機) across stage cues', () => {
    const parsed = parseScript(SAMPLE);
    // Position right after "設計"
    const idxDesign = parsed.speakableTokens.findIndex((t) => t.normalized === '計') + 1;

    const r = alignSpokenText(
      parsed.speakableTokens,
      idxDesign,
      '像我現在錄影用的這套題辭機它會及時聆聽我的聲音'
    );
    expect(r.matched).toBe(true);
    const lastMatched = parsed.speakableTokens[r.newCursor - 1];
    expect(lastMatched.normalized).toBe('音');
  });

  it('stays put when host ad-libs off-script instead of jumping falsely', () => {
    const parsed = parseScript(SAMPLE);
    const cursor = 10;

    const r = alignSpokenText(
      parsed.speakableTokens,
      cursor,
      '對了順便聊一下昨天台北下雨超級大真的一直下'
    );
    expect(r.matched).toBe(false);
    expect(r.newCursor).toBe(cursor);
  });

  it('recovers smoothly when host skips an entire sentence', () => {
    const parsed = parseScript(SAMPLE);
    // Cursor at beginning (after "哈囉大家好", index 5), host skips line 2 and jumps to line 3
    const cursor = 5;

    const r = alignSpokenText(
      parsed.speakableTokens,
      cursor,
      '像我現在錄影用的這套提詞機',
      'balanced',
      30
    );
    expect(r.matched).toBe(true);
    const lastMatched = parsed.speakableTokens[r.newCursor - 1];
    expect(lastMatched.normalized).toBe('機');
  });

  it('continues tracking cleanly after jumping backward with freshly reset transcript', () => {
    const parsed = parseScript(SAMPLE);
    // Simulate having progressed near the end, then clicking back to "歡迎回到..." (index 5)
    const clickedBackCursor = 5;
    const r = alignSpokenText(
      parsed.speakableTokens,
      clickedBackCursor,
      '歡迎回到今天的科技頻道'
    );
    expect(r.matched).toBe(true);
    expect(r.newCursor).toBe(16);
  });

  it('extracts ## chapter bookmarks without adding heading words to speakable tokens', () => {
    const scriptWithChapters = `## 開場段落
哈囉大家好
## 重點介紹
今天聊聊 AI`;
    const parsed = parseScript(scriptWithChapters);
    expect(parsed.chapters).toHaveLength(2);
    expect(parsed.chapters[0].title).toBe('開場段落');
    expect(parsed.chapters[0].targetTokenIndex).toBe(0);
    expect(parsed.chapters[1].title).toBe('重點介紹');
    expect(parsed.chapters[1].targetTokenIndex).toBe(5);
    const joined = parsed.speakableTokens.map((t) => t.normalized).join('');
    expect(joined).toBe('哈囉大家好今天聊聊ai');
  });
});
