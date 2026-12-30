import type { SpeechLanguage, SpeechResultEvent, SpeechStatus } from '../types/teleprompter';
import { isAppleMobileBrowser } from './audioMonitor';

export interface SpeechProviderCallbacks {
  onResult: (event: SpeechResultEvent) => void;
  onStatusChange: (status: SpeechStatus, message?: string) => void;
}

export interface SpeechProvider {
  isSupported(): boolean;
  start(language: SpeechLanguage, callbacks: SpeechProviderCallbacks): void;
  stop(): void;
  resetContext(): void;
  clearBufferOnly?(): void;
  setLanguage(language: SpeechLanguage): void;
}

export const DESKTOP_RECONNECT_DELAY_MS = 70;
export const APPLE_RECONNECT_BASE_DELAY_MS = 140;
export const APPLE_RECONNECT_MAX_DELAY_MS = 1200;

export const DESKTOP_WATCHDOG_INITIAL_MS = 1400;
export const DESKTOP_WATCHDOG_BACKOFF_MS = 2200;
export const APPLE_WATCHDOG_INITIAL_MS = 1800;
export const APPLE_WATCHDOG_BACKOFF_MS = 2500;

/**
 * Pure platform-split reconnect delay calculator for Web Speech API `onend`:
 * - Desktop / non-Apple: fast 70ms reconnect (within 60-80ms window).
 * - iPad / Apple mobile: conservative 140ms initial delay (within 120-160ms window)
 *   with exponential backoff (140 -> 280 -> 560 -> 1120 -> 1200ms cap) across consecutive
 *   empty `onend` events; resets immediately back to 140ms once a valid result arrives.
 */
export function computeReconnectDelayMs(
  isAppleMobile: boolean,
  consecutiveEmptyEnds = 0
): number {
  if (!isAppleMobile) {
    return DESKTOP_RECONNECT_DELAY_MS;
  }
  const streak = Math.max(0, Math.floor(consecutiveEmptyEnds));
  const scaled = APPLE_RECONNECT_BASE_DELAY_MS * Math.pow(2, streak);
  return Math.min(APPLE_RECONNECT_MAX_DELAY_MS, scaled);
}

/**
 * Pure platform-split `onstart` watchdog timeout calculator:
 * - Desktop / non-Apple: 1400ms initial, backs off to 2200ms on consecutive timeouts.
 * - iPad / Apple mobile: conservative 1800ms initial, backs off to 2500ms to prevent abort loops.
 */
export function computeWatchdogTimeoutMs(
  isAppleMobile: boolean,
  consecutiveWatchdogTimeouts = 0
): number {
  const timeouts = Math.max(0, Math.floor(consecutiveWatchdogTimeouts));
  if (!isAppleMobile) {
    return timeouts > 0 ? DESKTOP_WATCHDOG_BACKOFF_MS : DESKTOP_WATCHDOG_INITIAL_MS;
  }
  return timeouts > 0 ? APPLE_WATCHDOG_BACKOFF_MS : APPLE_WATCHDOG_INITIAL_MS;
}

/**
 * Strip pre-countdown stale interim text recorded at countdown zero watermark
 * so residual "3-2-1" noise never pollutes the opening spoken sentence.
 */
export function stripWatermarkPrefix(transcript: string, stalePrefix: string): string {
  const trimmed = transcript.trim();
  const stale = stalePrefix.trim();
  if (!trimmed) return '';
  if (!stale) return trimmed;
  if (trimmed === stale || stale.startsWith(trimmed)) {
    return '';
  }
  if (trimmed.startsWith(stale)) {
    return trimmed.slice(stale.length).trim();
  }
  if (stale.length >= 2 && trimmed.length >= stale.length) {
    let common = 0;
    while (
      common < stale.length &&
      common < trimmed.length &&
      stale[common] === trimmed[common]
    ) {
      common += 1;
    }
    if (common >= Math.ceil(stale.length * 0.6)) {
      return trimmed.slice(stale.length).trim();
    }
  }
  return trimmed;
}

export interface WebSpeechProviderOptions {
  isAppleMobile?: () => boolean;
}

// Browser Web Speech API minimal type definitions
interface BrowserSpeechRecognitionAlternative {
  transcript: string;
  confidence: number;
}

interface BrowserSpeechRecognitionResult {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: BrowserSpeechRecognitionAlternative;
}

interface BrowserSpeechRecognitionResultList {
  readonly length: number;
  [index: number]: BrowserSpeechRecognitionResult;
}

interface BrowserSpeechRecognitionEvent extends Event {
  readonly resultIndex: number;
  readonly results: BrowserSpeechRecognitionResultList;
}

interface BrowserSpeechRecognitionErrorEvent extends Event {
  readonly error: string;
  readonly message?: string;
}

interface BrowserSpeechRecognition extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  onstart: ((this: BrowserSpeechRecognition, ev: Event) => void) | null;
  onend: ((this: BrowserSpeechRecognition, ev: Event) => void) | null;
  onerror: ((this: BrowserSpeechRecognition, ev: BrowserSpeechRecognitionErrorEvent) => void) | null;
  onresult: ((this: BrowserSpeechRecognition, ev: BrowserSpeechRecognitionEvent) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognition;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function mapSpeechError(code: string): { fatal: boolean; message: string } {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return {
        fatal: true,
        message: '麥克風或語音辨識權限被拒絕，請在瀏覽器網址列允許麥克風存取。',
      };
    case 'audio-capture':
      return {
        fatal: true,
        message: '偵測不到可用的麥克風裝置，請確認收音設備已連接。',
      };
    case 'network':
      return {
        fatal: false,
        message: '語音辨識網路連線不穩，正在嘗試重新連線…',
      };
    case 'no-speech':
      return {
        fatal: false,
        message: '',
      };
    case 'aborted':
      return {
        fatal: false,
        message: '',
      };
    default:
      return {
        fatal: false,
        message: `語音辨識暫時中斷 (${code})，正在重新啟動…`,
      };
  }
}

/**
 * Browser-native Web Speech API provider with platform-split silent reconnection,
 * countdown-zero watermark filtering, and rolling transcript window management.
 */
export class WebSpeechProvider implements SpeechProvider {
  private recognition: BrowserSpeechRecognition | null = null;
  private shouldListen = false;
  private language: SpeechLanguage = 'zh-TW';
  private callbacks: SpeechProviderCallbacks | null = null;
  private reconnectTimer: number | null = null;
  private startWatchdogTimer: number | null = null;
  private recentFinalChunks: string[] = [];
  private sessionGen = 0;
  private lastStopTs = 0;
  private isAppleMobileFn: () => boolean;
  private consecutiveEmptyEnds = 0;
  private consecutiveWatchdogTimeouts = 0;
  private gotResultInCurrentRec = false;

  // Countdown-zero watermark state (filters pre-countdown residual results without restarting rec)
  private lastFinalizedEndIndex = 0;
  private lastInterimByIndex = new Map<number, string>();
  private watermarkResultIndex = 0;
  private watermarkInterimPrefix = new Map<number, string>();

  constructor(options?: WebSpeechProviderOptions) {
    this.isAppleMobileFn = options?.isAppleMobile ?? isAppleMobileBrowser;
  }

  isSupported(): boolean {
    return getSpeechRecognitionCtor() !== null;
  }

  setLanguage(language: SpeechLanguage): void {
    const changed = this.language !== language;
    this.language = language;
    if (changed && this.shouldListen && this.callbacks) {
      this.restartRecognition();
    }
  }

  start(language: SpeechLanguage, callbacks: SpeechProviderCallbacks): void {
    this.language = language;
    this.callbacks = callbacks;

    if (!this.isSupported()) {
      callbacks.onStatusChange(
        'unsupported',
        '目前瀏覽器不支援 Web Speech API，建議改用 Chrome 或 Edge，或切換為「定速捲動」模式。'
      );
      return;
    }

    this.shouldListen = true;
    this.sessionGen += 1;
    this.recentFinalChunks = [];
    this.consecutiveEmptyEnds = 0;
    this.consecutiveWatchdogTimeouts = 0;
    this.resetResultWatermark();
    this.clearTimers();

    // Ensure any previous recognizer instance is cleanly aborted before starting anew
    if (this.recognition) {
      const oldRec = this.recognition;
      this.recognition = null;
      oldRec.onstart = null;
      oldRec.onresult = null;
      oldRec.onerror = null;
      oldRec.onend = null;
      try {
        oldRec.abort();
      } catch {
        // Ignore
      }
    }

    // If toggled OFF -> ON rapidly on iOS/iPadOS Safari, give AVAudioSession a brief moment to release
    const sinceStop = performance.now() - this.lastStopTs;
    const gen = this.sessionGen;
    if (this.lastStopTs > 0 && sinceStop < 160) {
      this.reconnectTimer = window.setTimeout(() => {
        if (this.shouldListen && this.sessionGen === gen) {
          this.createAndStart();
        }
      }, Math.max(40, 160 - sinceStop));
    } else {
      this.createAndStart();
    }
  }

  stop(): void {
    this.shouldListen = false;
    this.sessionGen += 1;
    this.lastStopTs = performance.now();
    this.consecutiveEmptyEnds = 0;
    this.consecutiveWatchdogTimeouts = 0;
    this.resetResultWatermark();
    this.clearTimers();
    if (this.recognition) {
      const oldRec = this.recognition;
      this.recognition = null;
      try {
        oldRec.onstart = null;
        oldRec.onend = null;
        oldRec.onerror = null;
        oldRec.onresult = null;
        // abort() releases iOS/iPadOS hardware mic immediately (unlike stop() which lingers waiting for cloud finalization)
        oldRec.abort();
      } catch {
        // Ignore stop errors if already stopped
      }
    }
    this.callbacks?.onStatusChange('idle');
  }

  /**
   * Flush pre-countdown transcript buffer and record result-index / interim-prefix watermark
   * without stopping or restarting the active recognizer (preserves iPad AVAudioSession).
   */
  clearBufferOnly(): void {
    this.recentFinalChunks = [];
    this.watermarkResultIndex = this.lastFinalizedEndIndex;
    this.watermarkInterimPrefix = new Map(this.lastInterimByIndex);
  }

  private resetResultWatermark(): void {
    this.lastFinalizedEndIndex = 0;
    this.lastInterimByIndex.clear();
    this.watermarkResultIndex = 0;
    this.watermarkInterimPrefix.clear();
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.startWatchdogTimer !== null) {
      window.clearTimeout(this.startWatchdogTimer);
      this.startWatchdogTimer = null;
    }
  }

  /**
   * Flush accumulated transcript history and restart the active recognition
   * session cleanly so manual backward/forward jumps immediately resume
   * following from the new cursor without stale speech pulling it back.
   */
  resetContext(): void {
    this.recentFinalChunks = [];
    this.consecutiveEmptyEnds = 0;
    this.consecutiveWatchdogTimeouts = 0;
    this.resetResultWatermark();
    if (!this.shouldListen) return;

    this.sessionGen += 1;
    const gen = this.sessionGen;

    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.recognition) {
      const oldRec = this.recognition;
      this.recognition = null;
      let restarted = false;

      const restartNow = () => {
        if (restarted || !this.shouldListen || this.sessionGen !== gen) return;
        restarted = true;
        if (this.reconnectTimer !== null) {
          window.clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        this.createAndStart();
      };

      oldRec.onstart = null;
      oldRec.onresult = null;
      oldRec.onerror = null;
      oldRec.onend = restartNow;

      this.reconnectTimer = window.setTimeout(restartNow, 150);
      try {
        oldRec.abort();
      } catch {
        restartNow();
      }
    } else {
      this.createAndStart();
    }
  }

  private restartRecognition(): void {
    if (this.recognition) {
      try {
        this.recognition.stop();
      } catch {
        // Ignore
      }
    }
  }

  private createAndStart(): void {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor || !this.shouldListen) return;

    this.clearTimers();
    this.gotResultInCurrentRec = false;
    this.resetResultWatermark();

    const gen = this.sessionGen;
    const isAppleMobile = this.isAppleMobileFn();
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.lang = this.language;

    let started = false;

    rec.onstart = () => {
      if (!this.shouldListen || this.sessionGen !== gen) return;
      started = true;
      this.consecutiveWatchdogTimeouts = 0;
      if (this.startWatchdogTimer !== null) {
        window.clearTimeout(this.startWatchdogTimer);
        this.startWatchdogTimer = null;
      }
      this.callbacks?.onStatusChange('listening');
    };

    rec.onresult = (event: BrowserSpeechRecognitionEvent) => {
      if (!this.shouldListen || this.sessionGen !== gen) return;

      let interim = '';
      let latestFinal = '';
      let gotFinal = false;

      // Track raw result offsets & in-flight interims for countdown-zero watermark accuracy
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        const rawTranscript = res[0]?.transcript ?? '';
        if (res.isFinal) {
          this.lastFinalizedEndIndex = Math.max(this.lastFinalizedEndIndex, i + 1);
          this.lastInterimByIndex.delete(i);
        } else {
          this.lastInterimByIndex.set(i, rawTranscript);
        }
      }

      const startIdx = Math.max(event.resultIndex, this.watermarkResultIndex);
      for (let i = startIdx; i < event.results.length; i++) {
        const res = event.results[i];
        let transcript = res[0]?.transcript ?? '';

        if (this.watermarkInterimPrefix.has(i)) {
          const stalePrefix = this.watermarkInterimPrefix.get(i) ?? '';
          transcript = stripWatermarkPrefix(transcript, stalePrefix);
          if (res.isFinal) {
            this.watermarkInterimPrefix.delete(i);
          }
          if (!transcript) {
            continue;
          }
        }

        if (res.isFinal) {
          gotFinal = true;
          latestFinal += transcript;
          this.recentFinalChunks.push(transcript);
          // Keep only recent finalized chunks so rolling context stays fresh
          if (this.recentFinalChunks.length > 4) {
            this.recentFinalChunks.shift();
          }
        } else {
          interim += transcript;
        }
      }

      const finalContext = this.recentFinalChunks.join(' ').trim();
      const combined = `${finalContext} ${interim}`.trim();

      if (combined) {
        this.gotResultInCurrentRec = true;
        this.consecutiveEmptyEnds = 0;
        this.callbacks?.onResult({
          finalTranscript: latestFinal.trim(),
          interimTranscript: interim.trim(),
          combinedTranscript: combined,
          isFinal: gotFinal,
        });
      }
    };

    rec.onerror = (event: BrowserSpeechRecognitionErrorEvent) => {
      if (!this.shouldListen || this.sessionGen !== gen) return;
      const mapped = mapSpeechError(event.error);
      if (mapped.fatal) {
        this.shouldListen = false;
        this.callbacks?.onStatusChange('error', mapped.message);
      } else if (mapped.message) {
        this.callbacks?.onStatusChange('reconnecting', mapped.message);
      }
    };

    rec.onend = () => {
      if (!this.shouldListen || this.sessionGen !== gen) return;
      // Browser auto-ended session after silence or ~60s limit — reconnect with platform-split delay
      const delayMs = computeReconnectDelayMs(isAppleMobile, this.consecutiveEmptyEnds);
      if (!this.gotResultInCurrentRec) {
        this.consecutiveEmptyEnds += 1;
      } else {
        this.consecutiveEmptyEnds = 0;
      }
      this.callbacks?.onStatusChange('reconnecting');
      this.reconnectTimer = window.setTimeout(() => {
        if (this.shouldListen && this.sessionGen === gen) {
          this.createAndStart();
        }
      }, delayMs);
    };

    this.recognition = rec;
    try {
      rec.start();
      // Platform-split watchdog: if Safari/Chrome silently fails to emit onstart, abort & retry with backoff
      const watchdogMs = computeWatchdogTimeoutMs(
        isAppleMobile,
        this.consecutiveWatchdogTimeouts
      );
      this.startWatchdogTimer = window.setTimeout(() => {
        if (!started && this.shouldListen && this.sessionGen === gen) {
          this.consecutiveWatchdogTimeouts += 1;
          try {
            rec.onstart = null;
            rec.onresult = null;
            rec.onerror = null;
            rec.onend = null;
            rec.abort();
          } catch {
            // Ignore
          }
          if (this.recognition === rec) {
            this.recognition = null;
          }
          this.createAndStart();
        }
      }, watchdogMs);
    } catch {
      // Occasionally throws InvalidStateError if rapid restart; retry shortly
      const fallbackDelayMs = isAppleMobile
        ? Math.max(220, computeReconnectDelayMs(true, this.consecutiveEmptyEnds))
        : 220;
      this.reconnectTimer = window.setTimeout(() => {
        if (this.shouldListen && this.sessionGen === gen) {
          this.createAndStart();
        }
      }, fallbackDelayMs);
    }
  }
}
