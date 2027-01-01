// Copied from apps/web/lib/calls/ring.ts (on purpose no shared package): a fix goes into both files.
/** Beeps until the returned function is called. A page never clicked may stay silent. */
export function startRing(): () => void {
  const Context = window.AudioContext;
  if (Context === undefined) return () => {};
  try {
    const context = new Context();
    const beep = () => {
      void context.resume().catch(() => undefined);
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      gain.gain.value = 0.15;
      oscillator.frequency.value = 660;
      oscillator.connect(gain).connect(context.destination);
      oscillator.start();
      oscillator.stop(context.currentTime + 0.6);
    };
    beep();
    const timer = window.setInterval(beep, 1500);
    return () => {
      window.clearInterval(timer);
      void context.close().catch(() => undefined);
    };
  } catch {
    return () => {};
  }
}
