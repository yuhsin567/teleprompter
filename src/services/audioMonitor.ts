export interface AudioInputDevice {
  deviceId: string;
  label: string;
}

/**
 * Enumerate available microphone devices.
 * Note: Browser only reveals labels after getUserMedia permission is granted once.
 */
export async function listAudioInputDevices(): Promise<AudioInputDevice[]> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
    return [];
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((d) => d.kind === 'audioinput')
      .map((d, idx) => ({
        deviceId: d.deviceId,
        label: d.label || `麥克風裝置 ${idx + 1}`,
      }));
  } catch {
    return [];
  }
}

/**
 * Lightweight Web Audio API microphone volume monitor for real-time VU meter feedback.
 */
export class AudioLevelMonitor {
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private dataArray: Uint8Array<ArrayBuffer> | null = null;
  private rafId: number | null = null;
  private smoothedLevel = 0;

  async start(
    onLevel: (level: number) => void,
    deviceId?: string
  ): Promise<boolean> {
    this.stop();

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      return false;
    }

    try {
      const audioConstraint: MediaTrackConstraints | boolean = deviceId
        ? {
            deviceId: { ideal: deviceId },
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          }
        : {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          };

      this.stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint });
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.audioCtx = new AudioCtx();
      const source = this.audioCtx.createMediaStreamSource(this.stream);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.65;
      source.connect(this.analyser);

      this.dataArray = new Uint8Array(new ArrayBuffer(this.analyser.fftSize));

      const tick = () => {
        if (!this.analyser || !this.dataArray) return;
        this.analyser.getByteTimeDomainData(this.dataArray);

        let sumSq = 0;
        for (let i = 0; i < this.dataArray.length; i++) {
          const centered = (this.dataArray[i] - 128) / 128;
          sumSq += centered * centered;
        }
        const rms = Math.sqrt(sumSq / this.dataArray.length);
        // Scale RMS nicely into 0..1 visual range
        const normalized = Math.min(1, rms * 4.5);
        this.smoothedLevel = this.smoothedLevel * 0.65 + normalized * 0.35;
        onLevel(this.smoothedLevel);

        this.rafId = window.requestAnimationFrame(tick);
      };

      this.rafId = window.requestAnimationFrame(tick);
      return true;
    } catch {
      this.stop();
      return false;
    }
  }

  stop(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    this.analyser = null;
    this.dataArray = null;
    this.smoothedLevel = 0;
  }
}
