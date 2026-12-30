import { describe, expect, it } from 'vitest';
import { expandNumberToCjkChars, parseScript } from './tokenizer';
import {
  EXTRA_LOOKAHEAD_MAX,
  EXTRA_LOOKAHEAD_STEP,
  alignDualTrackTranscript,
  alignSpokenText,
  computeExtraLookahead,
  createDualTrackTranscriptState,
  nextConsecutiveMisses,
} from './aligner';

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

  it('does not reset consecutiveMisses when alignment stays at delta === 0 and expands extraLookahead (step 40, max 180)', () => {
    expect(EXTRA_LOOKAHEAD_STEP).toBe(40);
    expect(EXTRA_LOOKAHEAD_MAX).toBe(180);
    expect(computeExtraLookahead(0)).toBe(0);
    expect(computeExtraLookahead(1)).toBe(40);
    expect(computeExtraLookahead(2)).toBe(80);
    expect(computeExtraLookahead(4)).toBe(160);
    expect(computeExtraLookahead(5)).toBe(180);
    expect(computeExtraLookahead(6)).toBe(180);

    // Stagnant match (delta === 0) must NOT reset miss streak
    let misses = 0;
    misses = nextConsecutiveMisses(misses, 10, {
      newCursor: 10,
      matched: true,
      matchedTokens: 3,
      score: 6.0,
    });
    expect(misses).toBe(1);

    misses = nextConsecutiveMisses(misses, 10, {
      newCursor: 10,
      matched: true,
      matchedTokens: 2,
      score: 4.0,
    });
    expect(misses).toBe(2);

    // Unmatched attempt also increments
    misses = nextConsecutiveMisses(misses, 10, {
      newCursor: 10,
      matched: false,
      matchedTokens: 0,
      score: 0,
    });
    expect(misses).toBe(3);

    // Actual cursor movement (delta > 0) resets streak to 0
    misses = nextConsecutiveMisses(misses, 10, {
      newCursor: 25,
      matched: true,
      matchedTokens: 4,
      score: 8.0,
    });
    expect(misses).toBe(0);

    // Valid rewind (delta < 0) also resets streak to 0
    misses = nextConsecutiveMisses(2, 25, {
      newCursor: 20,
      matched: true,
      matchedTokens: 4,
      score: 7.5,
    });
    expect(misses).toBe(0);
  });

  it('escapes long skip-ahead deadlock when stale context causes delta === 0 before expanding window reaches new line', () => {
    // Build a long script where the speaker skips ~190 tokens ahead
    // (beyond old 75+60=135 cap, reachable within new 75+180=255 cap)
    const filler = Array.from(
      { length: 8 },
      (_, i) => `這是一段用來測試長距離跳句的填充內容編號第${i + 1}句。`
    ).join('\n');
    const longScript = `開頭先和大家打個招呼歡迎來到今天的節目。\n${filler}\n最後總結關鍵收穫感謝收看我們下次再見。`;
    const parsed = parseScript(longScript);

    let cursor = 10; // Right after "開頭先和大家打個招呼"
    let misses = 0;

    // Step 1: Stale finalContext still matches right at cursor (delta === 0)
    const rStale = alignSpokenText(
      parsed.speakableTokens,
      cursor,
      '先和大家打個招呼',
      'balanced',
      computeExtraLookahead(misses)
    );
    expect(rStale.matched).toBe(true);
    expect(rStale.newCursor).toBe(cursor);
    misses = nextConsecutiveMisses(misses, cursor, rStale);
    expect(misses).toBe(1);

    // Verify target is genuinely outside old max window (75 + 60 = 135)
    expect(parsed.speakableTokens.length - cursor).toBeGreaterThan(150);
    expect(parsed.speakableTokens.length - cursor).toBeLessThan(255);

    // Step 2: Speaker jumped ahead to the final sentence; expanding window recovers cleanly
    let recovered = false;
    for (let attempt = 0; attempt < 6; attempt++) {
      const extra = computeExtraLookahead(misses);
      const r = alignSpokenText(
        parsed.speakableTokens,
        cursor,
        '最後總結關鍵收穫感謝收看我們下次再見',
        'balanced',
        extra
      );
      misses = nextConsecutiveMisses(misses, cursor, r);
      if (r.matched && r.newCursor !== cursor) {
        cursor = r.newCursor;
        recovered = true;
        break;
      }
    }

    expect(recovered).toBe(true);
    expect(misses).toBe(0);
    expect(cursor).toBe(parsed.speakableTokens.length);
  });

  it('expands natural Chinese numbers, years, decimals, percentages, and 兩/二 with zero alignment lag (S05)', () => {
    expect(expandNumberToCjkChars('10').join('')).toBe('十');
    expect(expandNumberToCjkChars('15').join('')).toBe('十五');
    expect(expandNumberToCjkChars('20').join('')).toBe('二十');
    expect(expandNumberToCjkChars('30').join('')).toBe('三十');
    expect(expandNumberToCjkChars('35').join('')).toBe('三十五');
    expect(expandNumberToCjkChars('100').join('')).toBe('一百');
    expect(expandNumberToCjkChars('105').join('')).toBe('一百零五');
    expect(expandNumberToCjkChars('2026', '年').join('')).toBe('二零二六');
    expect(expandNumberToCjkChars('3.14').join('')).toBe('三點一四');
    expect(expandNumberToCjkChars('30%').join('')).toBe('百分之三十');
    expect(expandNumberToCjkChars('100%').join('')).toBe('百分之一百');

    const numScript =
      '我們只要 15 分鐘就能完成 20 項設定，效率提升 30%，準確率高達 100%，在 2026 年版本誤差低於 3.14，總共有 200 個範例與 105 種模板，還有 35 個快捷鍵。';
    const parsed = parseScript(numScript);

    let cursor = 0;
    const utterances = [
      '我們只要十五分鐘',
      '就能完成二十項設定',
      '效率提升百分之三十',
      '準確率高達百分之一百',
      '在二零二六年版本誤差低於三點一四',
      '總共有兩百個範例與一百零五種模板',
      '還有三十五個快捷鍵',
    ];

    for (const spoken of utterances) {
      const r = alignSpokenText(parsed.speakableTokens, cursor, spoken);
      expect(r.matched).toBe(true);
      expect(r.newCursor).toBeGreaterThan(cursor);
      cursor = r.newCursor;
    }

    // Zero lag at the end of the entire numeric-heavy sentence
    expect(cursor).toBe(parsed.speakableTokens.length);
  });

  it('weights long English words, 2-3 letter acronyms, and incomplete interim prefixes smoothly (S04)', () => {
    const mixedScript =
      '這套系統整合了 AI 與 SDK 並透過 API 提供 PWA 與 QR 掃描，同時支援 WebRTC 同步和 Workflow 自動化與 Teleprompter 引擎。';
    const parsed = parseScript(mixedScript);

    // Track acronyms AI, SDK, API, PWA, QR accurately
    const rAcronyms = alignSpokenText(
      parsed.speakableTokens,
      0,
      '這套系統整合了AI與SDK並透過API提供PWA與QR掃描'
    );
    expect(rAcronyms.matched).toBe(true);
    const scanIdx = parsed.speakableTokens.findIndex((t) => t.normalized === '描') + 1;
    expect(rAcronyms.newCursor).toBe(scanIdx);

    // Incomplete interim English prefix ("we" / "web" for "WebRTC") must not stall preceding text
    const rInterimPrefix = alignSpokenText(
      parsed.speakableTokens,
      scanIdx,
      '同時支援 we'
    );
    expect(rInterimPrefix.matched).toBe(true);
    expect(rInterimPrefix.newCursor).toBeGreaterThan(scanIdx);

    // Speaking a single long English word ("WebRTC" / "Workflow" / "Teleprompter") advances without waiting for extra CJK tokens
    const webrtcIdx = parsed.speakableTokens.findIndex((t) => t.normalized === 'webrtc');
    const rSingleLong = alignSpokenText(parsed.speakableTokens, webrtcIdx, 'WebRTC');
    expect(rSingleLong.matched).toBe(true);
    expect(rSingleLong.newCursor).toBe(webrtcIdx + 1);

    const teleIdx = parsed.speakableTokens.findIndex((t) => t.normalized === 'teleprompter');
    const rTele = alignSpokenText(parsed.speakableTokens, teleIdx, 'Teleprompter');
    expect(rTele.matched).toBe(true);
    expect(rTele.newCursor).toBe(teleIdx + 1);
  });

  it('uses dual-track unconsumed watermark so stale finalized chunks do not interfere with fresh interim speech', () => {
    const script =
      '大家好歡迎來到今天的直播現場。今天第一段先介紹背景故事。接下來第二段直接展示核心功能示範。';
    const parsed = parseScript(script);
    const dualState = createDualTrackTranscriptState();
    let cursor = 0;

    // Utterance 1 finalized
    const r1 = alignDualTrackTranscript(
      parsed.speakableTokens,
      cursor,
      {
        finalTranscript: '大家好歡迎來到今天的直播現場',
        interimTranscript: '',
        combinedTranscript: '大家好歡迎來到今天的直播現場',
        isFinal: true,
      },
      'balanced',
      0,
      dualState
    );
    expect(r1.matched).toBe(true);
    cursor = r1.newCursor;

    // Utterance 2 interim: combinedTranscript still carries old finalized chunk,
    // while interimTranscript carries the fresh speech
    const r2 = alignDualTrackTranscript(
      parsed.speakableTokens,
      cursor,
      {
        finalTranscript: '',
        interimTranscript: '今天第一段先介紹',
        combinedTranscript: '大家好歡迎來到今天的直播現場 今天第一段先介紹',
        isFinal: false,
      },
      'balanced',
      0,
      dualState
    );
    expect(r2.matched).toBe(true);
    expect(r2.newCursor).toBeGreaterThan(cursor);
    cursor = r2.newCursor;

    // Incremental interim extension consumes only the new unconsumed delta + tiny bridge
    const r3 = alignDualTrackTranscript(
      parsed.speakableTokens,
      cursor,
      {
        finalTranscript: '',
        interimTranscript: '今天第一段先介紹背景故事接下來第二段直接展示核心功能示範',
        combinedTranscript:
          '大家好歡迎來到今天的直播現場 今天第一段先介紹背景故事接下來第二段直接展示核心功能示範',
        isFinal: false,
      },
      'balanced',
      0,
      dualState
    );
    expect(r3.matched).toBe(true);
    expect(r3.newCursor).toBe(parsed.speakableTokens.length);
  });

  it('recovers from ultra-long skip-ahead >= 270 tokens via Global Anchor Rescue (S08b)', () => {
    const filler = Array.from(
      { length: 14 },
      (_, i) =>
        `這是用來驗證超長距離跨段跳句脫困機制的背景說明文字段落編號第${i + 1}段。`
    ).join('\n');
    const longScript = `開場先跟大家問聲好歡迎收看本日節目。\n${filler}\n壓軸重點總結全面提升拍攝流暢度感謝各位收看。`;
    const parsed = parseScript(longScript);

    let cursor = 8; // After "開場先跟大家問聲"
    let misses = 0;

    // Ensure the skip distance is strictly >= 270 tokens (beyond M1 255-token cap)
    const targetStart = parsed.speakableTokens.findIndex((t) => t.normalized === '壓');
    expect(targetStart - cursor).toBeGreaterThanOrEqual(270);

    let recovered = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      const extra = computeExtraLookahead(misses);
      const r = alignSpokenText(
        parsed.speakableTokens,
        cursor,
        '壓軸重點總結全面提升拍攝流暢度',
        'balanced',
        extra,
        { consecutiveMisses: misses }
      );
      misses = nextConsecutiveMisses(misses, cursor, r);
      if (r.matched && r.newCursor !== cursor) {
        cursor = r.newCursor;
        recovered = true;
        break;
      }
    }

    expect(recovered).toBe(true);
    expect(misses).toBe(0);
    expect(cursor).toBeGreaterThan(targetStart + 10);
  });

  it('guarantees strictly 0 false jumps during 8-15 char off-script ad-libs and repeated sentences (S09)', () => {
    const repeatedHook = '各位觀眾記得按讚訂閱並且開啟小鈴鐺通知。';
    const bodyA = Array.from(
      { length: 6 },
      (_, i) => `第一主題深入剖析燈光佈置與鏡頭構圖細節要點第${i + 1}條。`
    ).join('\n');
    const bodyB = Array.from(
      { length: 6 },
      (_, i) => `第二主題分享收音降噪與剪輯節奏控管實戰經驗第${i + 1}條。`
    ).join('\n');
    const script = `哈囉歡迎回到頻道今天內容非常精彩。\n${bodyA}\n${repeatedHook}\n${bodyB}\n${repeatedHook}\n最後預告下週特別企劃敬請期待。`;
    const parsed = parseScript(script);

    const startCursor = 8;
    let cursor = startCursor;
    let misses = 0;

    // 1. Multiple consecutive 8-15 char off-script ad-libs pushing misses & extraLookahead to max (180)
    const adLibs = [
      '對了順便聊一下昨天台北下雨超級大',
      '剛剛工作人員幫我遞了一杯冰拿鐵',
      '大家現在看畫面光線會不會太刺眼呢',
      '其實我昨天晚上熬夜剪片差點睡過頭',
      '我們現場冷氣開得有點強稍微穿件外套',
      '好了扯遠了我們趕快拉回正題繼續說',
    ];

    for (const adLib of adLibs) {
      const extra = computeExtraLookahead(misses);
      const r = alignSpokenText(
        parsed.speakableTokens,
        cursor,
        adLib,
        'balanced',
        extra,
        { consecutiveMisses: misses }
      );
      misses = nextConsecutiveMisses(misses, cursor, r);
      if (r.matched && r.newCursor !== cursor) {
        cursor = r.newCursor;
      }
      expect(cursor).toBe(startCursor);
    }

    // Confirm misses escalated into Global Rescue territory yet produced ZERO false jumps
    expect(misses).toBeGreaterThanOrEqual(5);

    // 2. Ambiguous repeated sentence occurring twice far ahead must NOT trigger a blind jump
    const rAmbiguous = alignSpokenText(
      parsed.speakableTokens,
      cursor,
      '各位觀眾記得按讚訂閱並且開啟小鈴鐺',
      'balanced',
      computeExtraLookahead(misses),
      { consecutiveMisses: misses }
    );
    expect(rAmbiguous.matched).toBe(false);
    expect(rAmbiguous.newCursor).toBe(startCursor);

    // 3. Unique disambiguating clause immediately after the second repeated hook locks accurately
    const rUnique = alignSpokenText(
      parsed.speakableTokens,
      cursor,
      '最後預告下週特別企劃敬請期待',
      'balanced',
      computeExtraLookahead(misses),
      { consecutiveMisses: misses }
    );
    expect(rUnique.matched).toBe(true);
    expect(rUnique.newCursor).toBe(parsed.speakableTokens.length);
  });

  it('passes end-to-end streaming dual-track regression across S01-S09 core scenarios', () => {
    const filler = Array.from(
      { length: 14 },
      (_, i) => `這段是跨段跳讀測試的背景補充內容編號第${i + 1}段文字。`
    ).join('\n');
    const fullScript = `## 第一章 開場
[微笑看鏡頭]
哈囉大家好，歡迎回到今天的科技頻道！
我們只要 15 分鐘就能把效率提升 30%，整合 AI 與 WebRTC Workflow 提詞機。
【停頓 1 秒】
像我現在錄影用的這套提詞機，它會即時聆聽我的聲音。
${filler}
## 第二章 壓軸結尾
壓軸總結全面升級流暢度感謝各位收看下次見。`;

    const parsed = parseScript(fullScript);
    const dual = createDualTrackTranscriptState();
    let cursor = 0;
    let misses = 0;

    const feedStream = (evt: {
      finalTranscript: string;
      interimTranscript: string;
      isFinal: boolean;
    }) => {
      const combined = `${evt.finalTranscript} ${evt.interimTranscript}`.trim();
      const extra = computeExtraLookahead(misses);
      const res = alignDualTrackTranscript(
        parsed.speakableTokens,
        cursor,
        {
          finalTranscript: evt.finalTranscript,
          interimTranscript: evt.interimTranscript,
          combinedTranscript: combined,
          isFinal: evt.isFinal,
        },
        'balanced',
        extra,
        dual,
        { consecutiveMisses: misses }
      );
      misses = nextConsecutiveMisses(misses, cursor, res);
      if (res.matched && res.newCursor !== cursor) {
        cursor = res.newCursor;
      }
      return res;
    };

    // S01 + S03: Incremental CJK streaming past chapter heading and stage cue
    feedStream({ finalTranscript: '', interimTranscript: '哈囉大家', isFinal: false });
    expect(cursor).toBe(4);
    feedStream({
      finalTranscript: '哈囉大家好歡迎回到今天的科技頻道',
      interimTranscript: '',
      isFinal: true,
    });
    expect(cursor).toBe(16);

    // S05 + S04: Natural Chinese numbers (15, 30%) + English acronyms & long words
    feedStream({
      finalTranscript: '',
      interimTranscript: '我們只要十五分鐘就能把效率提升百分之三十整合AI與WebRTC',
      isFinal: false,
    });
    const webrtcIdx = parsed.speakableTokens.findIndex((t) => t.normalized === 'webrtc');
    expect(cursor).toBeGreaterThanOrEqual(webrtcIdx + 1);

    // S02: Homophones (題辭機 -> 提詞機, 及時 -> 即時) across 【停頓 1 秒】 cue
    feedStream({
      finalTranscript: 'Workflow題辭機像我現在錄影用的這套題辭機它會及時聆聽我的聲音',
      interimTranscript: '',
      isFinal: true,
    });
    const voiceIdx = parsed.speakableTokens.findIndex((t) => t.normalized === '音');
    expect(cursor).toBe(voiceIdx + 1);

    // S06: Confirmed short rewind (speaker repeats previous phrase within lookbehind window)
    const beforeRewind = cursor;
    feedStream({
      finalTranscript: '即時聆聽我的',
      interimTranscript: '',
      isFinal: true,
    });
    expect(cursor).toBeLessThan(beforeRewind);

    // S09: Consecutive off-script ad-libs -> strictly 0 false jumps
    const frozenCursor = cursor;
    for (const adLib of [
      '剛剛外面的施工聲音有點大請見諒',
      '對了今天下午天氣轉涼記得帶外套',
      '好我們先喝口水再回到剛剛的主題',
    ]) {
      feedStream({ finalTranscript: '', interimTranscript: adLib, isFinal: false });
      expect(cursor).toBe(frozenCursor);
    }

    // S08b: Ultra-long skip-ahead (>= 270 tokens) to final chapter via Global Anchor Rescue
    const finaleStart = parsed.speakableTokens.findIndex((t) => t.normalized === '壓');
    expect(finaleStart - cursor).toBeGreaterThanOrEqual(270);

    for (let attempt = 0; attempt < 4 && cursor < finaleStart; attempt++) {
      feedStream({
        finalTranscript: '壓軸總結全面升級流暢度感謝各位收看下次見',
        interimTranscript: '',
        isFinal: true,
      });
    }
    expect(cursor).toBe(parsed.speakableTokens.length);
    expect(misses).toBe(0);
  });
});
