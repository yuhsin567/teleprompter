export type PrompterMode = 'voice' | 'auto' | 'manual';

export type SpeechLanguage = 'zh-TW' | 'zh-CN' | 'en-US';

export type AlignmentSensitivity = 'strict' | 'balanced' | 'relaxed';

export type FollowPreset = 'gentle' | 'standard' | 'responsive';

export type TrackingState = 'tracking' | 'waiting' | 'catching' | 'reconnecting';

export type PrompterTheme = 'obsidian' | 'pure-black' | 'contrast-yellow';

export type SpeechEngine = 'browser' | 'deepgram';

export type DeviceProfileKey = 'mobile' | 'tablet' | 'desktop';

export interface DeviceLayoutProfile {
  fontSize: number;
  contentWidth: number;
  lineHeight: number;
}

export interface ScriptDocument {
  id: string;
  title: string;
  content: string;
  updatedAt: number;
  createdAt: number;
}

export interface PrompterSettings {
  fontSize: number; // px, 28 - 160 (up to 120pt)
  lineHeight: number; // 1.3 - 2.2
  contentWidth: number; // %, 45 - 95 (narrower reduces eye scan on camera)
  guideLinePosition: number; // %, 20 - 50 from top
  mirrorHorizontal: boolean;
  mirrorVertical: boolean;
  theme: PrompterTheme;
  autoScrollSpeed: number; // px per second, 15 - 240
  language: SpeechLanguage;
  sensitivity: AlignmentSensitivity;
  selectedMicId: string; // '' for default
  showLiveTranscript: boolean;
  showReadingGuide: boolean;
  dimReadText: boolean;
  wordsPerMinute: number; // for duration estimation & pace meter target (chars/min)
  scrollLeadLines: number; // 0 - 2.5 lines ahead of current spoken word
  micNoiseGate: number; // 0 - 0.4 minimum mic level gate to ignore ambient noise
  countdownSeconds: number; // 0, 3, or 5 seconds before starting
  speechEngine: SpeechEngine;
  deepgramApiKey: string;
  followPreset: FollowPreset;
}

export interface SpeakableToken {
  /** Global index in script's speakable token array */
  index: number;
  /** Original segment ID this token belongs to (for DOM scroll targeting) */
  segmentId: string;
  /** Paragraph index */
  paragraphIndex: number;
  /** Normalized display/comparison text (lowercase for EN, digit->CN for numbers) */
  normalized: string;
  /** Exact pinyin without tone (for CJK) or lowercase word (for EN) */
  phonetic: string;
  /** Loose phonetic (Taiwanese Mandarin retroflex/nasal collapsed) */
  loosePhonetic: string;
  /** Whether this token is a CJK character or English word */
  kind: 'cjk' | 'latin';
}

export interface DisplaySegment {
  id: string;
  kind: 'word' | 'cue' | 'chapter' | 'punct' | 'space';
  text: string;
  /** Inclusive start index in SpeakableToken[] (only for kind === 'word') */
  speakableStart?: number;
  /** Exclusive end index in SpeakableToken[] (only for kind === 'word') */
  speakableEnd?: number;
}

export interface ScriptChapter {
  id: string;
  title: string;
  paragraphIndex: number;
  /** First speakable token index at or after this chapter heading */
  targetTokenIndex: number;
}

export interface ParsedParagraph {
  index: number;
  segments: DisplaySegment[];
}

export interface ParsedScript {
  paragraphs: ParsedParagraph[];
  speakableTokens: SpeakableToken[];
  chapters: ScriptChapter[];
  /** Character/word count for timing estimation (excludes cues, chapters & punctuation) */
  speakableCount: number;
}

export type SpeechStatus = 'idle' | 'listening' | 'reconnecting' | 'error' | 'unsupported';

export interface SpeechResultEvent {
  /** Finalized text in the current recognition session segment */
  finalTranscript: string;
  /** Live unstable interim text currently being spoken */
  interimTranscript: string;
  /** Combined rolling transcript for alignment */
  combinedTranscript: string;
  /** Whether the latest chunk was finalized */
  isFinal: boolean;
}
