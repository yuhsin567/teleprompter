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

  it('returns null for invalid or non-import hashes', async () => {
    expect(await parseScriptFromHash('#other=123')).toBeNull();
    expect(await parseScriptFromHash('#import=z.invalid!!!')).toBeNull();
  });
});
