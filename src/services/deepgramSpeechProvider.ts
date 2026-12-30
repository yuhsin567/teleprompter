import type { SpeechLanguage } from '../types/teleprompter';
import {
  stripWatermarkPrefix,
  type SpeechProvider,
  type SpeechProviderCallbacks,
} from './speechProvider';

const TARGET_SAMPLE_RATE = 16000;
const WORKLET_PROCESSOR_NAME = 'flowprompt-pcm-processor';
const FALLBACK_SCRIPT_PROCESSOR_BUFFER_SIZE = 2048;

export const DEEPGRAM_ENDPOINTING_MS = '200';
export const DEEPGRAM_SMART_FORMAT = 'false';

/**
 * Inline AudioWorkletProcessor code loaded via Blob URL so Vite bundling,
 * GitHub Pages subpaths, and offline PWA caches require zero external worker files.
 * Buffers ~20-40ms of input audio (1024 samples at >=32kHz, 512 samples at <32kHz),
 * downsamples to 16kHz linear16 PCM off the main thread, and transfers the Int16 buffer.
 */
const PCM_WORKLET_PROCESSOR_CODE = `
class FlowPromptPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = ${TARGET_SAMPLE_RATE};
    this.frameSize = sampleRate < 32000 ? 512 : 1024;
    this.buffer = new Float32Array(this.frameSize);
    this.offset = 0;
  }

  downsampleToInt16(input, inputRate) {
    if (inputRate === this.targetRate) {
      const out = new Int16Array(input.length);
      for (let i = 0; i < input.length; i++) {
        const s = Math.max(-1, Math.min(1, input[i]));
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      return out;
    }

    const ratio = inputRate / this.targetRate;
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

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel || channel.length === 0) return true;

    let readIdx = 0;
    while (readIdx < channel.length) {
      const remaining = this.frameSize - this.offset;
      const toCopy = Math.min(remaining, channel.length - readIdx);
      this.buffer.set(channel.subarray(readIdx, readIdx + toCopy), this.offset);
      this.offset += toCopy;
      readIdx += toCopy;

      if (this.offset >= this.frameSize) {
        const pcm = this.downsampleToInt16(this.buffer, sampleRate);
        this.port.postMessage(pcm.buffer, [pcm.buffer]);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor('${WORKLET_PROCESSOR_NAME}', FlowPromptPcmProcessor);
`;

export function downsampleToInt16(input: Float32Array, inputSampleRate: number): Int16Array {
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

export function buildDeepgramWebSocketUrl(language: SpeechLanguage): string {
  const params = new URLSearchParams({
    model: 'nova-2',
    language: mapDeepgramLang(language),
    encoding: 'linear16',
    sample_rate: String(TARGET_SAMPLE_RATE),
    channels: '1',
    interim_results: 'true',
    smart_format: DEEPGRAM_SMART_FORMAT,
    endpointing: DEEPGRAM_ENDPOINTING_MS,
  });
  return `wss://api.deepgram.com/v1/listen?${params.toString()}`;
}

export type DeepgramCaptureMode = 'worklet' | 'script-processor' | null;

/**
 * High-accuracy cloud streaming STT via Deepgram Nova-2 WebSocket using raw linear16 PCM.
 * Uses an off-main-thread AudioWorkletNode (inline Blob URL) with automatic fallback to
 * ScriptProcessorNode(2048, 1, 1) on unsupported browsers.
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
  private workletNode: AudioWorkletNode | null = null;
  private workletBlobUrl: string | null = null;
  private processor: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private captureMode: DeepgramCaptureMode = null;
  private keepAliveTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private recentFinalChunks: string[] = [];
  private ignoreUntilTs = 0;
  private sessionGen = 0;

  // Countdown zero watermark state (filters pre-countdown residual noise without tearing down stream)
  private lastAudioEndSec = 0;
  private watermarkAudioSec = 0;
  private lastInterimTranscript = '';
  private watermarkInterimText = '';
  private watermarkGraceUntilTs = 0;

  constructor(apiKey: string, deviceId = '') {
    this.apiKey = apiKey.trim();
    this.deviceId = deviceId;
  }

  getCaptureMode(): DeepgramCaptureMode {
    return this.captureMode;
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
    this.resetWatermarkState();
    void this.openSession(this.sessionGen);
  }

  /**
   * Mark countdown-zero watermark without interrupting or restarting the live audio stream.
   * Residual pre-countdown interim/final speech arriving right after countdown hits 0 is ignored.
   */
  clearBufferOnly(): void {
    this.recentFinalChunks = [];
    this.watermarkAudioSec = this.lastAudioEndSec;
    this.watermarkInterimText = this.lastInterimTranscript;
    this.watermarkGraceUntilTs = performance.now() + 260;
  }

  resetContext(): void {
    this.recentFinalChunks = [];
    this.watermarkInterimText = '';
    this.lastInterimTranscript = '';
    // Briefly drop in-flight cloud transcripts from right before a backward click
    this.ignoreUntilTs = performance.now() + 260;
  }

  stop(): void {
    this.shouldListen = false;
    this.sessionGen += 1;
    this.resetWatermarkState();
    this.cleanupResources();
    this.callbacks?.onStatusChange('idle');
  }

  private resetWatermarkState(): void {
    this.lastAudioEndSec = 0;
    this.watermarkAudioSec = 0;
    this.lastInterimTranscript = '';
    this.watermarkInterimText = '';
    this.watermarkGraceUntilTs = 0;
  }

  private restartStream(): void {
    if (!this.shouldListen) return;
    this.sessionGen += 1;
    this.resetWatermarkState();
    this.cleanupResources();
    void this.openSession(this.sessionGen);
  }

  private revokeWorkletUrl(): void {
    if (this.workletBlobUrl) {
      try {
        URL.revokeObjectURL(this.workletBlobUrl);
      } catch {
        // Ignore
      }
      this.workletBlobUrl = null;
    }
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
    if (this.workletNode) {
      try {
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      } catch {
        // Ignore
      }
      this.workletNode = null;
    }
    this.revokeWorkletUrl();
    if (this.processor) {
      this.processor.onaudioprocess = null;
      this.processor.disconnect();
      this.processor = null;
    }
    if (this.source) {
      this.source.disconnect();
      this.source = null;
    }
    this.captureMode = null;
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

  private async tryPrepareAudioWorklet(audioCtx: AudioContext): Promise<boolean> {
    if (
      !audioCtx.audioWorklet ||
      typeof audioCtx.audioWorklet.addModule !== 'function' ||
      typeof AudioWorkletNode === 'undefined' ||
      typeof Blob === 'undefined' ||
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function'
    ) {
      return false;
    }

    const blob = new Blob([PCM_WORKLET_PROCESSOR_CODE], {
      type: 'application/javascript',
    });
    const url = URL.createObjectURL(blob);
    this.workletBlobUrl = url;
    try {
      await audioCtx.audioWorklet.addModule(url);
      return true;
    } catch {
      return false;
    } finally {
      this.revokeWorkletUrl();
    }
  }

  private attachAudioCapture(
    audioCtx: AudioContext,
    stream: MediaStream,
    socket: WebSocket,
    gen: number,
    workletReady: boolean
  ): void {
    const source = audioCtx.createMediaStreamSource(stream);
    this.source = source;

    if (workletReady) {
      try {
        const workletNode = new AudioWorkletNode(audioCtx, WORKLET_PROCESSOR_NAME);
        this.workletNode = workletNode;
        this.captureMode = 'worklet';

        workletNode.port.onmessage = (event: MessageEvent) => {
          if (
            !this.shouldListen ||
            this.sessionGen !== gen ||
            socket.readyState !== WebSocket.OPEN
          ) {
            return;
          }
          const payload = event.data;
          if (payload instanceof ArrayBuffer) {
            socket.send(payload);
          } else if (ArrayBuffer.isView(payload)) {
            socket.send(payload.buffer);
          }
        };

        source.connect(workletNode);
        workletNode.connect(audioCtx.destination);
        return;
      } catch {
        this.workletNode = null;
      }
    }

    // Safe fallback for environments without AudioWorklet support
    const processor = audioCtx.createScriptProcessor(
      FALLBACK_SCRIPT_PROCESSOR_BUFFER_SIZE,
      1,
      1
    );
    this.processor = processor;
    this.captureMode = 'script-processor';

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
  }

  private async openSession(gen: number): Promise<void> {
    if (!this.shouldListen || this.sessionGen !== gen) return;
    // Reset countdown watermark on every fresh WebSocket session because Deepgram's
    // audio timeline restarts at 0.0s after network reconnects.
    this.resetWatermarkState();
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
      if (!this.shouldListen || this.sessionGen !== gen) {
        this.cleanupResources();
        return;
      }

      const workletReady = await this.tryPrepareAudioWorklet(audioCtx);
      if (!this.shouldListen || this.sessionGen !== gen) {
        this.cleanupResources();
        return;
      }

      const wsUrl = buildDeepgramWebSocketUrl(this.language);
      const socket = new WebSocket(wsUrl, ['token', this.apiKey]);
      this.socket = socket;

      socket.onopen = () => {
        if (!this.shouldListen || this.sessionGen !== gen) {
          socket.close();
          return;
        }
        this.callbacks?.onStatusChange('listening', '');
        this.attachAudioCapture(audioCtx, stream, socket, gen, workletReady);

        this.keepAliveTimer = window.setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'KeepAlive' }));
          }
        }, 8000);
      };

      socket.onmessage = (event) => {
        if (!this.shouldListen || this.sessionGen !== gen) return;
        const now = performance.now();
        if (now < this.ignoreUntilTs) return;

        try {
          const data = JSON.parse(String(event.data)) as {
            is_final?: boolean;
            start?: number;
            duration?: number;
            channel?: { alternatives?: Array<{ transcript?: string }> };
          };
          const rawTranscript = data.channel?.alternatives?.[0]?.transcript?.trim() ?? '';
          const isFinal = Boolean(data.is_final);

          const hasAudioSpan =
            typeof data.start === 'number' && typeof data.duration === 'number';
          const segEndSec = hasAudioSpan ? (data.start as number) + (data.duration as number) : 0;
          if (hasAudioSpan && segEndSec > this.lastAudioEndSec) {
            this.lastAudioEndSec = segEndSec;
          }

          if (!rawTranscript) {
            if (isFinal) {
              this.lastInterimTranscript = '';
              this.watermarkInterimText = '';
            }
            return;
          }

          // Track latest raw interim before filtering so clearBufferOnly() always snapshots current speech
          if (isFinal) {
            this.lastInterimTranscript = '';
          } else {
            this.lastInterimTranscript = rawTranscript;
          }

          // Audio-offset watermark: drop segments spoken strictly before countdown hit 0
          if (
            this.watermarkAudioSec > 0 &&
            hasAudioSpan &&
            segEndSec <= this.watermarkAudioSec + 0.05
          ) {
            if (isFinal) {
              this.watermarkInterimText = '';
            }
            return;
          }

          // Strip residual pre-countdown interim prefix if Deepgram extends the same segment across countdown zero
          let transcript = rawTranscript;
          if (this.watermarkInterimText) {
            transcript = stripWatermarkPrefix(rawTranscript, this.watermarkInterimText);
            if (isFinal) {
              this.watermarkInterimText = '';
            } else if (!transcript && now < this.watermarkGraceUntilTs) {
              return;
            }
          }

          if (!transcript) return;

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
