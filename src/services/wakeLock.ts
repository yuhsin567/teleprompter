/**
 * Screen Wake Lock helper so laptop/tablet screens do not dim during recording.
 */
export class ScreenWakeLock {
  private sentinel: WakeLockSentinel | null = null;
  private active = false;

  async acquire(): Promise<void> {
    this.active = true;
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return;
    try {
      this.sentinel = await navigator.wakeLock.request('screen');
      this.sentinel.addEventListener('release', () => {
        this.sentinel = null;
      });
    } catch {
      // Ignore if battery saver / unsupported environment rejects
    }
  }

  async handleVisibilityChange(): Promise<void> {
    if (this.active && document.visibilityState === 'visible' && !this.sentinel) {
      await this.acquire();
    }
  }

  async release(): Promise<void> {
    this.active = false;
    if (this.sentinel) {
      try {
        await this.sentinel.release();
      } catch {
        // Ignore
      }
      this.sentinel = null;
    }
  }
}
