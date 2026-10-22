import { describe, expect, it } from 'vitest';
import { MAX_TIMEOUT_MS, StallTimer, type StallTimerOptions } from './stall.js';

function setup(o: Partial<StallTimerOptions> = {}) {
  let now = 0;
  let busy = true;
  const timers: { fire: () => void; ms: number }[] = [];
  const events: string[] = [];
  const stall = new StallTimer({
    ms: 1000,
    clock: () => now,
    timer: (fire, ms) => {
      timers.push({ fire, ms });
      return () => undefined; // a cancel that cannot stop an already-queued fire
    },
    busy: () => busy,
    onStall: () => events.push('stall'),
    onError: (_err, source) => events.push(`error:${source}`),
    ...o,
  });
  return {
    stall,
    timers,
    events,
    advance: (ms: number) => (now += ms),
    setBusy: (b: boolean) => (busy = b),
  };
}

describe('StallTimer', () => {
  it('fires after ms without a mark, re-arming for the rest when marked meanwhile', () => {
    const t = setup();
    t.stall.mark();
    t.advance(600);
    t.stall.mark();
    t.advance(400);
    t.timers[0]!.fire();
    expect(t.events).toEqual([]);
    expect(t.timers[1]!.ms).toBe(600);
    t.advance(600);
    t.timers[1]!.fire();
    expect(t.events).toEqual(['stall']);
  });

  it('a stale fire after stop() or replacement does nothing', () => {
    const t = setup();
    t.stall.mark();
    t.stall.stop();
    t.stall.mark(); // a new generation
    t.advance(5000);
    t.timers[0]!.fire(); // the stopped one, queued anyway
    expect(t.events).toEqual([]);
    expect(t.stall.armed).toBe(true);
    t.timers[1]!.fire();
    expect(t.events).toEqual(['stall']);
  });

  it('is not armed while idle, and an idle fire does not re-arm', () => {
    const t = setup();
    t.setBusy(false);
    t.stall.mark();
    expect(t.timers).toHaveLength(0);
    t.setBusy(true);
    t.stall.mark();
    t.setBusy(false);
    t.advance(5000);
    t.timers[0]!.fire();
    expect([t.events, t.timers.length, t.stall.armed]).toEqual([[], 1, false]);
  });

  it('clamps to the setTimeout limit and chains beyond it', () => {
    const t = setup({ ms: MAX_TIMEOUT_MS * 2 });
    t.stall.mark();
    expect(t.timers[0]!.ms).toBe(MAX_TIMEOUT_MS);
    t.advance(MAX_TIMEOUT_MS);
    t.timers[0]!.fire();
    expect(t.timers[1]!.ms).toBe(MAX_TIMEOUT_MS);
    expect(t.events).toEqual([]);
  });

  it('reports a throwing clock or timer instead of stalling silently', () => {
    const c = setup({
      clock: () => {
        throw new Error('clock');
      },
    });
    expect(c.stall.mark()).toBe(false);
    const tm = setup({
      timer: () => {
        throw new Error('timer');
      },
    });
    expect(tm.stall.mark()).toBe(true);
    expect([c.events, tm.events]).toEqual([['error:clock'], ['error:timer']]);
  });
});
