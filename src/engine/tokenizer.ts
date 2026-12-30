import { pinyin } from 'pinyin-pro';
import type {
  DisplaySegment,
  ParsedParagraph,
  ParsedScript,
  ScriptChapter,
  SpeakableToken,
} from '../types/teleprompter';

const DIGIT_TO_CJK: Record<string, string> = {
  '0': '零',
  '1': '一',
  '2': '二',
  '3': '三',
  '4': '四',
  '5': '五',
  '6': '六',
  '7': '七',
  '8': '八',
  '9': '九',
};

// Cache pinyin computations for fast real-time tokenization
const pinyinCache = new Map<string, string>();
const loosePinyinCache = new Map<string, string>();

const CJK_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/;

export function getCharPinyin(ch: string): string {
  const cached = pinyinCache.get(ch);
  if (cached !== undefined) return cached;

  const py = pinyin(ch, { toneType: 'none', type: 'string', v: true })
    .trim()
    .toLowerCase();
  const result = py || ch;
  pinyinCache.set(ch, result);
  return result;
}

/**
 * Collapse common Taiwanese/Mandarin phonetic confusions:
 * zh/z, ch/c, sh/s, eng/en, ing/in, ang/an, f/h (kept distinct to avoid over-matching), l/n
 */
export function toLoosePinyin(py: string): string {
  const cached = loosePinyinCache.get(py);
  if (cached !== undefined) return cached;

  let res = py;
  // Normalize 'liang' (兩) -> 'er' equivalence handled in similarity, keep regular rules clean
  if (res.startsWith('zh')) res = 'z' + res.slice(2);
  else if (res.startsWith('ch')) res = 'c' + res.slice(2);
  else if (res.startsWith('sh')) res = 's' + res.slice(2);

  if (res.endsWith('eng')) res = res.slice(0, -1);
  else if (res.endsWith('ing')) res = res.slice(0, -1);

  if (res.startsWith('n') && res.length > 1) res = 'l' + res.slice(1);

  loosePinyinCache.set(py, res);
  return res;
}

function makeCjkToken(
  ch: string,
  index: number,
  segmentId: string,
  paragraphIndex: number
): SpeakableToken {
  const phonetic = getCharPinyin(ch);
  return {
    index,
    segmentId,
    paragraphIndex,
    normalized: ch,
    phonetic,
    loosePhonetic: toLoosePinyin(phonetic),
    kind: 'cjk',
  };
}

function makeLatinToken(
  word: string,
  index: number,
  segmentId: string,
  paragraphIndex: number
): SpeakableToken {
  const lower = word.toLowerCase();
  return {
    index,
    segmentId,
    paragraphIndex,
    normalized: lower,
    phonetic: lower,
    loosePhonetic: lower,
    kind: 'latin',
  };
}

/**
 * Expand a non-negative integer (< 100,000,000) into natural spoken Mandarin CJK characters.
 * e.g. 10 -> ['十'], 15 -> ['十', '五'], 20 -> ['二', '十'], 35 -> ['三', '十', '五'],
 * 100 -> ['一', '百'], 105 -> ['一', '百', '零', '五'], 1200 -> ['一', '千', '二', '百'].
 */
function expandIntegerToNaturalCjk(n: number, omitLeadingOneInTens = true): string[] {
  if (!Number.isFinite(n) || n < 0) return [];
  if (n === 0) return ['零'];

  if (n < 10) {
    return [DIGIT_TO_CJK[String(n)]];
  }

  if (n < 100) {
    const tens = Math.floor(n / 10);
    const ones = n % 10;
    const out: string[] = [];
    if (tens === 1 && omitLeadingOneInTens) {
      out.push('十');
    } else {
      out.push(DIGIT_TO_CJK[String(tens)], '十');
    }
    if (ones > 0) {
      out.push(DIGIT_TO_CJK[String(ones)]);
    }
    return out;
  }

  if (n < 1000) {
    const hundreds = Math.floor(n / 100);
    const rem = n % 100;
    const out = [DIGIT_TO_CJK[String(hundreds)], '百'];
    if (rem === 0) return out;
    if (rem < 10) {
      out.push('零', DIGIT_TO_CJK[String(rem)]);
    } else {
      out.push(...expandIntegerToNaturalCjk(rem, false));
    }
    return out;
  }

  if (n < 10000) {
    const thousands = Math.floor(n / 1000);
    const rem = n % 1000;
    const out = [DIGIT_TO_CJK[String(thousands)], '千'];
    if (rem === 0) return out;
    if (rem < 10) {
      out.push('零', DIGIT_TO_CJK[String(rem)]);
    } else if (rem < 100) {
      out.push('零', ...expandIntegerToNaturalCjk(rem, true));
    } else {
      out.push(...expandIntegerToNaturalCjk(rem, false));
    }
    return out;
  }

  if (n < 100000000) {
    const wan = Math.floor(n / 10000);
    const rem = n % 10000;
    const out = [...expandIntegerToNaturalCjk(wan, true), '萬'];
    if (rem === 0) return out;
    if (rem < 1000) {
      out.push('零', ...expandIntegerToNaturalCjk(rem, true));
    } else {
      out.push(...expandIntegerToNaturalCjk(rem, false));
    }
    return out;
  }

  return expandDigitByDigit(String(n));
}

function expandDigitByDigit(str: string): string[] {
  const chars: string[] = [];
  for (const ch of str) {
    if (DIGIT_TO_CJK[ch]) {
      chars.push(DIGIT_TO_CJK[ch]);
    } else if (ch === '.') {
      chars.push('點');
    }
  }
  return chars;
}

/**
 * Expand a numeric string (with optional commas, decimal point, or trailing '%')
 * into spoken CJK tokens matching natural Mandarin speech:
 * - Natural cardinals: 10->十, 15->十五, 20->二十, 35->三十五, 100->一百, 105->一百零五
 * - Years / digit-by-digit codes: 2026->二零二六, 0912->零九一二
 * - Decimals: 3.14->三點一四, 15.5->十五點五
 * - Percentages: 30%->百分之三十, 3.5%->百分之三點五, standalone %->百分比
 */
export function expandNumberToCjkChars(numStr: string, nextChar?: string): string[] {
  const trimmed = numStr.trim();
  if (!trimmed) return [];

  if (trimmed === '%') {
    return ['百', '分', '比'];
  }

  if (trimmed.endsWith('%')) {
    const inner = trimmed.slice(0, -1);
    const innerChars = expandNumberToCjkChars(inner);
    return innerChars.length > 0 ? ['百', '分', '之', ...innerChars] : ['百', '分', '比'];
  }

  const hasComma = trimmed.includes(',');
  const cleaned = trimmed.replace(/,/g, '');
  const parts = cleaned.split('.');

  // Multi-dot strings (e.g. version numbers like 1.2.3) -> digit-by-digit with 點
  if (parts.length > 2) {
    return expandDigitByDigit(cleaned);
  }

  // Decimal numbers (e.g. 3.14 -> 三點一四, 15.5 -> 十五點五)
  if (parts.length === 2) {
    const [intPart, fracPart] = parts;
    const intChars =
      intPart.length > 1 && intPart.startsWith('0')
        ? expandDigitByDigit(intPart)
        : intPart.length > 0
        ? expandNumberToCjkChars(intPart)
        : ['零'];
    const fracChars = expandDigitByDigit(fracPart);
    return [...intChars, '點', ...fracChars];
  }

  const digits = parts[0];
  if (!/^\d+$/.test(digits)) {
    return expandDigitByDigit(cleaned);
  }

  // Leading-zero codes / phone numbers (e.g. 0912, 007, 08) -> digit-by-digit
  if (digits.length > 1 && digits.startsWith('0')) {
    return expandDigitByDigit(digits);
  }

  const val = Number(digits);

  // Four-digit calendar years (1900..2099) without commas: read digit-by-digit (e.g. 2026 -> 二零二六)
  // Round 2000 without trailing '年' stays cardinal ('二千'); '2000年' becomes '二零零零'
  if (
    !hasComma &&
    digits.length === 4 &&
    val >= 1900 &&
    val <= 2099 &&
    (nextChar === '年' || val % 1000 !== 0)
  ) {
    return expandDigitByDigit(digits);
  }

  // Very long non-round digit sequences (IDs/phone numbers) -> digit-by-digit
  if (!hasComma && digits.length >= 6 && val % 1000 !== 0) {
    return expandDigitByDigit(digits);
  }

  if (val >= 0 && val < 100000000) {
    return expandIntegerToNaturalCjk(val, true);
  }

  return expandDigitByDigit(digits);
}

/**
 * Tokenize a raw teleprompter script into structured paragraphs + flat speakable tokens.
 * Stage cues wrapped in [...] or 【...】 are kept visually as 'cue' segments but excluded from voice alignment.
 */
export function parseScript(rawText: string): ParsedScript {
  const lines = rawText.replace(/\r\n/g, '\n').split('\n');
  const paragraphs: ParsedParagraph[] = [];
  const speakableTokens: SpeakableToken[] = [];
  const chapters: ScriptChapter[] = [];

  // Master regex matching:
  // 1. Stage cues: [...] or 【...】
  // 2. Single CJK character
  // 3. Numbers (integers, decimals, comma-grouped numbers, optional trailing %) or standalone %
  // 4. English/Latin words (including contractions like don't or hyphenated words like AI-powered)
  // 5. Whitespace
  // 6. Any other punctuation / symbol
  const TOKEN_RE =
    /(\[[^\]\n]*\]|【[^】\n]*】)|([\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff])|(\d+(?:[.,]\d+)*%?|%)|([A-Za-z]+(?:['’-][A-Za-z]+)*)|(\s+)|([^\s])/g;
  const CHAPTER_RE = /^\s*#{1,3}\s+(.+?)\s*$/;

  let segCounter = 0;

  lines.forEach((line, paragraphIndex) => {
    const chapterMatch = CHAPTER_RE.exec(line);
    if (chapterMatch) {
      const title = chapterMatch[1].trim();
      const segId = `seg-${paragraphIndex}-${segCounter++}`;
      chapters.push({
        id: `chapter-${paragraphIndex}`,
        title,
        paragraphIndex,
        targetTokenIndex: speakableTokens.length,
      });
      paragraphs.push({
        index: paragraphIndex,
        segments: [{ id: segId, kind: 'chapter', text: title }],
      });
      return;
    }

    const segments: DisplaySegment[] = [];
    let match: RegExpExecArray | null;
    TOKEN_RE.lastIndex = 0;

    while ((match = TOKEN_RE.exec(line)) !== null) {
      const [full, cue, cjk, num, latin, space] = match;
      const segId = `seg-${paragraphIndex}-${segCounter++}`;

      if (cue) {
        segments.push({ id: segId, kind: 'cue', text: full });
      } else if (cjk) {
        const start = speakableTokens.length;
        speakableTokens.push(makeCjkToken(cjk, start, segId, paragraphIndex));
        segments.push({
          id: segId,
          kind: 'word',
          text: full,
          speakableStart: start,
          speakableEnd: start + 1,
        });
      } else if (num) {
        const afterMatch = line.slice(match.index + full.length).trimStart();
        const nextChar = afterMatch.length > 0 ? afterMatch[0] : undefined;
        const expanded = expandNumberToCjkChars(num, nextChar);
        if (expanded.length > 0) {
          const start = speakableTokens.length;
          for (const digitChar of expanded) {
            speakableTokens.push(
              makeCjkToken(digitChar, speakableTokens.length, segId, paragraphIndex)
            );
          }
          segments.push({
            id: segId,
            kind: 'word',
            text: full,
            speakableStart: start,
            speakableEnd: speakableTokens.length,
          });
        } else {
          segments.push({ id: segId, kind: 'punct', text: full });
        }
      } else if (latin) {
        const start = speakableTokens.length;
        speakableTokens.push(makeLatinToken(latin, start, segId, paragraphIndex));
        segments.push({
          id: segId,
          kind: 'word',
          text: full,
          speakableStart: start,
          speakableEnd: start + 1,
        });
      } else if (space) {
        segments.push({ id: segId, kind: 'space', text: full });
      } else {
        segments.push({ id: segId, kind: 'punct', text: full });
      }
    }

    paragraphs.push({ index: paragraphIndex, segments });
  });

  return {
    paragraphs,
    speakableTokens,
    chapters,
    speakableCount: speakableTokens.length,
  };
}

/**
 * Tokenize a live ASR transcript string into SpeakableToken[] for matching.
 */
export function tokenizeTranscript(text: string): SpeakableToken[] {
  const tokens: SpeakableToken[] = [];
  const RE =
    /([\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff])|(\d+(?:[.,]\d+)*%?|%)|([A-Za-z]+(?:['’-][A-Za-z]+)*)/g;

  let match: RegExpExecArray | null;
  while ((match = RE.exec(text)) !== null) {
    const [full, cjk, num, latin] = match;
    if (cjk) {
      tokens.push(makeCjkToken(cjk, tokens.length, 'asr', 0));
    } else if (num) {
      const afterMatch = text.slice(match.index + full.length).trimStart();
      const nextChar = afterMatch.length > 0 ? afterMatch[0] : undefined;
      for (const ch of expandNumberToCjkChars(num, nextChar)) {
        tokens.push(makeCjkToken(ch, tokens.length, 'asr', 0));
      }
    } else if (latin) {
      tokens.push(makeLatinToken(latin, tokens.length, 'asr', 0));
    }
  }
  return tokens;
}

export function isCjkChar(ch: string): boolean {
  return CJK_CHAR_RE.test(ch);
}
