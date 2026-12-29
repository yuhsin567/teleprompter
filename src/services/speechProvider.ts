import type { SpeechLanguage, SpeechResultEvent, SpeechStatus } from '../types/teleprompter';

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
 * Browser-native Web Speech API provider with automatic silent reconnection
 * and rolling transcript window management.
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

  clearBufferOnly(): void {
    this.recentFinalChunks = [];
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

    const gen = this.sessionGen;
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.lang = this.language;

    let started = false;

    rec.onstart = () => {
      if (!this.shouldListen || this.sessionGen !== gen) return;
      started = true;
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

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        const transcript = res[0]?.transcript ?? '';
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
      // Browser auto-ended session after silence or ~60s limit — seamlessly reconnect
      this.callbacks?.onStatusChange('reconnecting');
      this.reconnectTimer = window.setTimeout(() => {
        if (this.shouldListen && this.sessionGen === gen) {
          this.createAndStart();
        }
      }, 180);
    };

    this.recognition = rec;
    try {
      rec.start();
      // Watchdog: if iOS/iPadOS Safari silently fails to emit onstart after rapid toggle, retry once cleanly
      this.startWatchdogTimer = window.setTimeout(() => {
        if (!started && this.shouldListen && this.sessionGen === gen) {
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
      }, 2400);
    } catch {
      // Occasionally throws InvalidStateError if rapid restart; retry shortly
      this.reconnectTimer = window.setTimeout(() => {
        if (this.shouldListen && this.sessionGen === gen) {
          this.createAndStart();
        }
      }, 220);
    }
  }
}
