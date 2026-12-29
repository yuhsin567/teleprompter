import { describe, expect, it } from 'vitest';
import { buildScriptShareUrl, parseScriptFromHash } from './scriptShare';

describe('scriptShare encode/decode', () => {
  it('round-trips Traditional Chinese & mixed English scripts via URL hash', async () => {
    const original = {
      title: '2026 拍攝稿',
      content: '## 開場\n[微笑] 哈囉大家好，今天要介紹 FlowPrompt 提詞機！',
    };
    const url = await buildScriptShareUrl(original);
    const hash = url.slice(url.indexOf('#'));
    const decoded = await parseScriptFromHash(hash);
    expect(decoded).toEqual(original);
  });

  it('handles large multi-KB scripts without CompressionStream backpressure deadlock', async () => {
    const repeated =
      '今天這一集非常精彩，我們要來聊聊 2026 年最受矚目的 AI Workflow 與拍攝提詞實戰經驗。\n'.repeat(
        120
      );
    const original = {
      title: '超長完整腳本測試',
      content: repeated,
    };
    const url = await buildScriptShareUrl(original);
    const hash = url.slice(url.indexOf('#'));
    const decoded = await parseScriptFromHash(hash);
    expect(decoded).toEqual(original);
  });

  it('returns null for invalid or non-import hashes', async () => {
    expect(await parseScriptFromHash('#other=123')).toBeNull();
    expect(await parseScriptFromHash('#import=z.invalid!!!')).toBeNull();
  });
});
