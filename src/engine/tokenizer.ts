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
 * Expand a numeric string into spoken CJK digit tokens.
 * e.g. "2026" -> ['二', '零', '二', '六']
 * Handles simple natural Chinese numbers (like 10..99) or digit-by-digit cleanly.
 */
function expandNumberToCjkChars(numStr: string): string[] {
  const chars: string[] = [];
  for (const ch of numStr) {
    if (DIGIT_TO_CJK[ch]) {
      chars.push(DIGIT_TO_CJK[ch]);
    } else if (ch === '.') {
      chars.push('點');
    }
  }
  return chars;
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
  // 3. Numbers (integers or decimals, optionally with commas like 1,000)
  // 4. English/Latin words (including contractions like don't or hyphenated words like AI-powered)
  // 5. Whitespace
  // 6. Any other punctuation / symbol
  const TOKEN_RE =
    /(\[[^\]\n]*\]|【[^】\n]*】)|([\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff])|(\d+(?:[.,]\d+)*)|([A-Za-z]+(?:['’-][A-Za-z]+)*)|(\s+)|([^\s])/g;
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
        const expanded = expandNumberToCjkChars(num.replace(/,/g, ''));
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
    /([\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff])|(\d+(?:\.\d+)?)|([A-Za-z]+(?:['’-][A-Za-z]+)*)/g;

  let match: RegExpExecArray | null;
  while ((match = RE.exec(text)) !== null) {
    const [, cjk, num, latin] = match;
    if (cjk) {
      tokens.push(makeCjkToken(cjk, tokens.length, 'asr', 0));
    } else if (num) {
      for (const ch of expandNumberToCjkChars(num)) {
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
