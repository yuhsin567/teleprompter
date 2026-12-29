import type { SpeechLanguage } from '../types/teleprompter';
import type { SpeechProvider, SpeechProviderCallbacks } from './speechProvider';

const TARGET_SAMPLE_RATE = 16000;

function downsampleToInt16(input: Float32Array, inputSampleRate: number): Int16Array {
  if (inputSampleRate === TARGET_SAMPLE_RATE) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  const ratio = inputSampleRate / TARGET_SAMPLE_RATE;
  const newLength = Math.max(1, Math.round(input.length / ratio));
  const result = new Int16Array(newLength);
  let offsetResult = 0;
  let offsetBuffer = 0;

  while (offsetResult < result.length) {
    const nextOffsetBuffer = Math.min(input.length, Math.round((offsetResult + 1) * ratio));
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer; i++) {
      accum += input[i];
      count++;
    }
    const sample = count > 0 ? Math.max(-1, Math.min(1, accum / count)) : 0;
    result[offsetResult] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }
  return result;
}

function mapDeepgramLang(lang: SpeechLanguage): string {
  switch (lang) {
    case 'zh-TW':
      return 'zh-TW';
    case 'zh-CN':
      return 'zh-CN';
    case 'en-US':
      return 'en-US';
    default:
      return 'zh-TW';
  }
}

/**
 * High-accuracy cloud streaming STT via Deepgram Nova-2 WebSocket using raw linear16 PCM,
 * ensuring cross-browser reliability on iPadOS Safari, Chrome, and Edge.
 */
export class DeepgramSpeechProvider implements SpeechProvider {
  private apiKey: string;
  private deviceId: string;
  private language: SpeechLanguage = 'zh-TW';
  private callbacks: SpeechProviderCallbacks | null = null;
  private shouldListen = false;
  private socket: WebSocket | null = null;
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private keepAliveTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private recentFinalChunks: string[] = [];
  private ignoreUntilTs = 0;
  private sessionGen = 0;

  constructor(apiKey: string, deviceId = '') {
    this.apiKey = apiKey.trim();
    this.deviceId = deviceId;
  }

  setApiKey(apiKey: string): void {
    this.apiKey = apiKey.trim();
  }

  setDeviceId(deviceId: string): void {
    this.deviceId = deviceId;
  }

  isSupported(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof WebSocket !== 'undefined' &&
      Boolean(navigator.mediaDevices?.getUserMedia)
    );
  }

  setLanguage(language: SpeechLanguage): void {
    const changed = this.language !== language;
    this.language = language;
    if (changed && this.shouldListen && this.callbacks) {
      this.restartStream();
    }
  }

  start(language: SpeechLanguage, callbacks: SpeechProviderCallbacks): void {
    this.language = language;
    this.callbacks = callbacks;

    if (!this.apiKey) {
      callbacks.onStatusChange(
        'error',
        '尚未填入 Deepgram API Key，請先至右側「設定」填入，或切回免費瀏覽器語音。'
      );
      return;
    }

    if (!this.isSupported()) {
      callbacks.onStatusChange('unsupported', '此瀏覽器不支援麥克風即時串流辨識。');
      return;
    }

    this.shouldListen = true;
    this.sessionGen += 1;
    this.recentFinalChunks = [];
    this.ignoreUntilTs = 0;
    void this.openSession(this.sessionGen);
  }

  resetContext(): void {
    this.recentFinalChunks = [];
    // Briefly drop in-flight cloud transcripts from right before a backward click
    this.ignoreUntilTs = performance.now() + 260;
  }

  stop(): void {
    this.shouldListen = false;
    this.sessionGen += 1;
    this.cleanupResources();
    this.callbacks?.onStatusChange('idle');
  }

  private restartStream(): void {
    if (!this.shouldListen) return;
    this.sessionGen += 1;
    this.cleanupResources();
    void this.openSession(this.sessionGen);
  }

  private cleanupResources(): void {
    if (this.keepAliveTimer !== null) {
      window.clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.processor) {
      this.processor.onaudioprocess = null;
      this.processor.disconnect();
      this.processor = null;
    }
    if (this.source) {
      this.source.disconnect();
      this.source = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.socket) {
      try {
        this.socket.onopen = null;
        this.socket.onmessage = null;
        this.socket.onerror = null;
        this.socket.onclose = null;
        if (this.socket.readyState === WebSocket.OPEN) {
          this.socket.send(JSON.stringify({ type: 'CloseStream' }));
        }
        this.socket.close();
      } catch {
        // Ignore
      }
      this.socket = null;
    }
  }

  private async openSession(gen: number): Promise<void> {
    if (!this.shouldListen || this.sessionGen !== gen) return;
    this.callbacks?.onStatusChange('reconnecting', '正在連接 Deepgram 雲端語音…');

    try {
      const constraints: MediaStreamConstraints = {
        audio: this.deviceId
          ? {
              deviceId: { exact: this.deviceId },
              echoCancellation: true,
              noiseSuppression: true,
            }
          : {
              echoCancellation: true,
              noiseSuppression: true,
            },
        video: false,
      };

      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      if (!this.shouldListen || this.sessionGen !== gen) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.stream = stream;

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const audioCtx = new AudioCtx();
      this.audioCtx = audioCtx;
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }

      const params = new URLSearchParams({
        model: 'nova-2',
        language: mapDeepgramLang(this.language),
        encoding: 'linear16',
        sample_rate: String(TARGET_SAMPLE_RATE),
        channels: '1',
        interim_results: 'true',
        smart_format: 'true',
        endpointing: '300',
      });

      const wsUrl = `wss://api.deepgram.com/v1/listen?${params.toString()}`;
      const socket = new WebSocket(wsUrl, ['token', this.apiKey]);
      this.socket = socket;

      socket.onopen = () => {
        if (!this.shouldListen || this.sessionGen !== gen) {
          socket.close();
          return;
        }
        this.callbacks?.onStatusChange('listening', '');

        const source = audioCtx.createMediaStreamSource(stream);
        const processor = audioCtx.createScriptProcessor(4096, 1, 1);
        this.source = source;
        this.processor = processor;

        processor.onaudioprocess = (event) => {
          if (
            !this.shouldListen ||
            this.sessionGen !== gen ||
            socket.readyState !== WebSocket.OPEN
          ) {
            return;
          }
          const channelData = event.inputBuffer.getChannelData(0);
          const pcm = downsampleToInt16(channelData, audioCtx.sampleRate);
          socket.send(pcm.buffer);
        };

        source.connect(processor);
        processor.connect(audioCtx.destination);

        this.keepAliveTimer = window.setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'KeepAlive' }));
          }
        }, 8000);
      };

      socket.onmessage = (event) => {
        if (!this.shouldListen || this.sessionGen !== gen) return;
        if (performance.now() < this.ignoreUntilTs) return;

        try {
          const data = JSON.parse(String(event.data)) as {
            is_final?: boolean;
            channel?: { alternatives?: Array<{ transcript?: string }> };
          };
          const transcript = data.channel?.alternatives?.[0]?.transcript?.trim() ?? '';
          if (!transcript) return;

          const isFinal = Boolean(data.is_final);
          if (isFinal) {
            this.recentFinalChunks.push(transcript);
            if (this.recentFinalChunks.length > 4) {
              this.recentFinalChunks.shift();
            }
          }

          const finalContext = this.recentFinalChunks.join(' ').trim();
          const combined = isFinal
            ? finalContext
            : `${finalContext} ${transcript}`.trim();

          if (combined) {
            this.callbacks?.onResult({
              finalTranscript: isFinal ? transcript : '',
              interimTranscript: isFinal ? '' : transcript,
              combinedTranscript: combined,
              isFinal,
            });
          }
        } catch {
          // Ignore non-JSON control messages
        }
      };

      socket.onerror = () => {
        if (!this.shouldListen || this.sessionGen !== gen) return;
        this.callbacks?.onStatusChange(
          'error',
          'Deepgram 連線失敗，請檢查 API Key 是否正確或網路是否正常。'
        );
        this.shouldListen = false;
        this.cleanupResources();
      };

      socket.onclose = (ev) => {
        if (!this.shouldListen || this.sessionGen !== gen) return;
        // Auth failure (1008/4001) should fail fast instead of looping
        if (ev.code === 1008 || ev.code === 4001) {
          this.shouldListen = false;
          this.cleanupResources();
          this.callbacks?.onStatusChange(
            'error',
            'Deepgram API Key 驗證失敗，請至設定檢查金鑰。'
          );
          return;
        }
        this.cleanupResources();
        this.callbacks?.onStatusChange('reconnecting', 'Deepgram 連線中斷，正在重新連接…');
        this.reconnectTimer = window.setTimeout(() => {
          if (this.shouldListen && this.sessionGen === gen) {
            void this.openSession(gen);
          }
        }, 800);
      };
    } catch {
      if (!this.shouldListen || this.sessionGen !== gen) return;
      this.shouldListen = false;
      this.cleanupResources();
      this.callbacks?.onStatusChange(
        'error',
        '無法存取麥克風，請確認瀏覽器已允許麥克風權限。'
      );
    }
  }
}
