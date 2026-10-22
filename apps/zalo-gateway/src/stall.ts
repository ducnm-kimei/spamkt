// One re-arming stall timer, shared by the stream writer (admission waits) and the ingress (queued
// commands). It fires `onStall` when no `mark()` happened for `ms` while `busy()`. Not re-armed per
// mark: when it fires it checks the time since the last mark and sleeps again for the rest
// (chained above setTimeout's 2^31-1 ms limit). A fire from an older generation (cancelled or
// replaced, even if the injected cancel could not stop it) does nothing.

export const MAX_TIMEOUT_MS = 2 ** 31 - 1; // setTimeout's limit: larger values fire at once

/** Starts a one-shot timer (ms ≤ 2^31-1), returns its cancel function. */
export type Timer = (fire: () => void, ms: number) => () => void;

export interface StallTimerOptions {
  ms: number;
  clock: () => number; // monotonic ms
  timer: Timer;
  busy: () => boolean; // armed only while there is work that must progress
  onStall: () => void;
  /** The clock or the timer threw; the owner fails (a stall can no longer be detected). */
  onError: (err: unknown, source: 'clock' | 'timer') => void;
}

export class StallTimer {
  private cancel: (() => void) | null = null;
  private gen = 0;
  private last = 0;

  constructor(private readonly o: StallTimerOptions) {}

  get armed(): boolean {
    return this.cancel !== null;
  }

  /** Records progress and arms the timer when work is pending; false when the clock threw. */
  mark(): boolean {
    try {
      this.last = this.o.clock();
    } catch (err) {
      this.o.onError(err, 'clock');
      return false;
    }
    if (!this.cancel && this.o.busy()) this.arm(this.o.ms);
    return true;
  }

  /** Idle or failed: no timer stays pending (it would keep the event loop alive). */
  stop(): void {
    const cancel = this.cancel;
    this.cancel = null;
    this.gen++; // a timer whose cancel threw stays harmless when it fires
    try {
      cancel?.();
    } catch {
      // an injected cancel that throws: ignored, see gen
    }
  }

  private arm(ms: number): void {
    const gen = ++this.gen;
    const fire = () => {
      if (gen !== this.gen) return; // stale: cancelled or replaced
      this.cancel = null;
      if (!this.o.busy()) return;
      let rest: number;
      try {
        rest = this.last + this.o.ms - this.o.clock();
      } catch (err) {
        return this.o.onError(err, 'clock');
      }
      if (rest > 0) this.arm(rest);
      else this.o.onStall();
    };
    try {
      this.cancel = this.o.timer(fire, Math.max(1, Math.min(Math.ceil(ms), MAX_TIMEOUT_MS)));
    } catch (err) {
      this.o.onError(err, 'timer');
    }
  }
}
