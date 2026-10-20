import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type {
  AccountScope,
  MessagingChannel,
  SendCommand,
  SendResult,
  SessionStatus,
} from '@spamkt/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  createQueuedChannel,
  DEFAULT_SEND_LIMITS,
  LookupRejectedError,
  type QuotaHooks,
  type SendLimits,
} from './send-queue.js';

const HOUR = 3_600_000;
const START = Date.UTC(2026, 9, 20, 2, 0, 0);
const tenantId = '0190a6b2-0000-7000-8000-000000000001';
const channelAccountId = '0190a6b2-0000-7000-8000-000000000002';
const account: AccountScope = { tenantId, channelAccountId, kind: 'zalo_personal' };

type Priority = SendCommand['priority'];

const command = (priority: Priority = 'manual', text = 'xin chào'): SendCommand => ({
  tenantId,
  channelAccountId,
  externalMessageId: randomUUID(),
  origin: priority === 'campaign' ? 'campaign' : 'staff',
  priority,
  threadType: 'user',
  threadId: '123456789',
  content: { type: 'text', text },
  quoteMsgId: null,
});

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

/** Fake wall clock whose sleeps only end when the test advances time. */
function fakeTime(randomValue = 0) {
  let now = START;
  const sleeps: { until: number; resolve: () => void }[] = [];
  const deps = {
    now: () => now,
    sleep: (ms: number) =>
      new Promise<void>((resolve) => {
        sleeps.push({ until: now + ms, resolve });
      }),
    random: () => randomValue,
  };
  /** Moves the clock forward, waking each sleeper at its own deadline in order. */
  const advance = async (ms: number) => {
    const target = now + ms;
    await flush();
    for (;;) {
      sleeps.sort((a, b) => a.until - b.until);
      const first = sleeps[0];
      if (!first || first.until > target) break;
      sleeps.shift();
      now = Math.max(now, first.until);
      first.resolve();
      await flush();
    }
    now = target;
  };
  return { deps, advance, at: () => now };
}

/** In-memory channel that records when each send started; never talks to Zalo. */
class FakeChannel implements MessagingChannel {
  readonly kind = 'zalo_personal' as const;
  readonly sendStarts: { at: number; command: SendCommand }[] = [];
  lookups = 0;
  behaviour: (c: SendCommand) => Promise<SendResult> = (c) =>
    Promise.resolve({
      status: 'sent',
      tenantId: c.tenantId,
      channelAccountId: c.channelAccountId,
      externalMessageId: c.externalMessageId,
      externalEventId: `msg-${this.sendStarts.length}`,
      sentAt: new Date(this.clock()).toISOString(),
    });
  constructor(private readonly clock: () => number) {}
  start = () => Promise.resolve();
  stop = () => Promise.resolve();
  onEvent = () => () => undefined;
  downloadMedia = () => Promise.reject(new Error('not used'));
  status = (): SessionStatus | null => null;
  send(c: SendCommand): Promise<SendResult> {
    this.sendStarts.push({ at: this.clock(), command: c });
    return this.behaviour(c);
  }
  findUser(phone: string): Promise<string> {
    this.lookups++;
    return Promise.resolve(`uid-${phone}`);
  }
}

function setup(opts: { random?: number; limits?: Partial<SendLimits>; quota?: QuotaHooks } = {}) {
  const time = fakeTime(opts.random ?? 0);
  let fake: FakeChannel | undefined;
  const create = vi.fn(() => (fake = new FakeChannel(time.deps.now)));
  const channel = createQueuedChannel(create, time.deps, {
    limits: opts.limits,
    quota: opts.quota,
  });
  return { ...time, channel, fake: fake!, create };
}

const starts = (fake: FakeChannel) => fake.sendStarts.map((s) => s.at - START);

describe('createQueuedChannel: one serial lane per account', () => {
  it('builds the raw channel itself, once, and never returns its send', () => {
    const { channel, fake, create } = setup();
    expect(create).toHaveBeenCalledTimes(1);
    expect(channel.send).not.toBe(fake.send);
    expect(Object.values(channel)).not.toContain(fake);
  });

  it('ships defaults no looser than ADR 0001 (Q-01 still open)', () => {
    expect(DEFAULT_SEND_LIMITS).toMatchObject({
      sendsPerHour: 20,
      lookupsPerHour: 10,
      minGapMs: 5_000,
    });
    expect(DEFAULT_SEND_LIMITS.sendsPerDay).toBeLessThanOrEqual(20 * 24);
    expect(Object.isFrozen(DEFAULT_SEND_LIMITS)).toBe(true);
  });

  it('never imports the Zalo SDK', () => {
    const source = readFileSync(new URL('./send-queue.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/zca-js/);
  });

  it('runs one provider call at a time (concurrency 1)', async () => {
    const { channel, fake, advance } = setup();
    let release!: () => void;
    fake.behaviour = (c) =>
      fake.sendStarts.length === 1
        ? new Promise((resolve) => (release = () => resolve(sentFor(c))))
        : Promise.resolve(sentFor(c));
    const p1 = channel.send(command());
    const p2 = channel.send(command());
    await advance(DEFAULT_SEND_LIMITS.sendTimeoutMs - 1);
    expect(fake.sendStarts).toHaveLength(1);
    release();
    await expect(p1).resolves.toMatchObject({ status: 'sent' });
    await advance(10_000);
    await expect(p2).resolves.toMatchObject({ status: 'sent' });
    expect(fake.sendStarts).toHaveLength(2);
  });

  it.each([
    { random: 0, gap: 5_000 },
    { random: 0.5, gap: 7_500 },
    { random: 0.9999, gap: 9_999 },
  ])('spaces calls by minGap + jitter (random=$random → $gap ms)', async ({ random, gap }) => {
    const { channel, fake, advance } = setup({ random });
    const results = [channel.send(command()), channel.send(command()), channel.send(command())];
    await advance(gap - 1);
    expect(starts(fake)).toEqual([0]);
    await advance(1);
    expect(starts(fake)).toEqual([0, gap]);
    await advance(gap);
    expect(starts(fake)).toEqual([0, gap, 2 * gap]);
    await Promise.all(results);
  });

  it('sends manual before reminder before campaign, FIFO within a priority', async () => {
    const { channel, fake, advance } = setup();
    const order: Priority[] = ['campaign', 'campaign', 'reminder', 'manual', 'reminder', 'manual'];
    const sent = order.map((p, i) => channel.send(command(p, `${p}-${i}`)));
    await advance(HOUR);
    await Promise.all(sent);
    // The first campaign was already on the lane; the rest are reordered.
    expect(fake.sendStarts.map((s) => (s.command.content as { text: string }).text)).toEqual([
      'campaign-0',
      'manual-3',
      'manual-5',
      'reminder-2',
      'reminder-4',
      'campaign-1',
    ]);
  });

  it('lets a manual send that arrives during the gap overtake waiting campaigns', async () => {
    const { channel, fake, advance } = setup();
    const sent = [channel.send(command('campaign', 'c1')), channel.send(command('campaign', 'c2'))];
    await advance(2_000);
    sent.push(channel.send(command('manual', 'm1')));
    await advance(HOUR);
    await Promise.all(sent);
    expect(fake.sendStarts.map((s) => (s.command.content as { text: string }).text)).toEqual([
      'c1',
      'm1',
      'c2',
    ]);
  });
});

const sentFor = (c: SendCommand): SendResult => ({
  status: 'sent',
  tenantId: c.tenantId,
  channelAccountId: c.channelAccountId,
  externalMessageId: c.externalMessageId,
  externalEventId: 'msg',
  sentAt: new Date(START).toISOString(),
});

describe('rolling limits', () => {
  it('holds the 21st send of the hour until the first slot expires', async () => {
    const { channel, fake, advance } = setup({ limits: { maxWaitMs: 2 * HOUR } });
    const sent = Array.from({ length: 21 }, () => channel.send(command()));
    await advance(2 * HOUR);
    await Promise.all(sent);
    const at = starts(fake);
    expect(at).toHaveLength(21);
    expect(at[19]).toBe(19 * 5_000);
    expect(at[20]).toBe(HOUR);
    for (let i = 20; i < at.length; i++) {
      expect(at.filter((t) => t > at[i]! - HOUR && t <= at[i]!).length).toBeLessThanOrEqual(20);
    }
  });

  it('fails rate_limited (retryable, no provider call) when the wait passes maxWaitMs', async () => {
    const { channel, fake, advance } = setup();
    const sent = Array.from({ length: 21 }, () => channel.send(command()));
    await advance(HOUR / 2);
    const results = await Promise.all(sent);
    expect(fake.sendStarts).toHaveLength(20);
    expect(results[20]).toMatchObject({ status: 'failed', error: 'rate_limited', retryable: true });
  });

  it('enforces the per-day ceiling across hours', async () => {
    const limits = { sendsPerHour: 1_000, sendsPerDay: 3, maxWaitMs: 0 };
    const { channel, fake, advance } = setup({ limits: { ...limits, minGapMs: 0, jitterMs: 0 } });
    const sent = Array.from({ length: 4 }, () => channel.send(command()));
    await advance(1);
    const results = await Promise.all(sent);
    expect(fake.sendStarts).toHaveLength(3);
    expect(results[3]).toMatchObject({ error: 'rate_limited', retryable: true });
  });

  it('allows 10 lookups an hour, rejects the 11th, and the lookup cannot send', async () => {
    const { channel, fake, advance } = setup();
    const found = Array.from({ length: 11 }, (_, i) => channel.lookup((c) => c.findUser(`09${i}`)));
    const all = Promise.allSettled(found);
    await advance(HOUR / 2);
    const settled = await all;
    expect(fake.lookups).toBe(10);
    expect(settled[0]).toEqual({ status: 'fulfilled', value: 'uid-090' });
    const last = settled[10];
    expect(last?.status === 'rejected' && last.reason).toBeInstanceOf(LookupRejectedError);
    expect(last?.status === 'rejected' && (last.reason as LookupRejectedError).code).toBe(
      'rate_limited',
    );
  });

  it('gives a lookup task the channel without send', async () => {
    const { channel, fake, advance } = setup();
    const bypass = channel.lookup((c) => (c as unknown as MessagingChannel).send(command()));
    const rejected = expect(bypass).rejects.toThrow(/bypasses the account queue/);
    await advance(1);
    await rejected;
    expect(fake.sendStarts).toHaveLength(0);
  });

  it('shares the gap between lookups and sends', async () => {
    const { channel, fake, advance } = setup();
    const look = channel.lookup((c) => c.findUser('0901'));
    const sent = channel.send(command());
    await advance(4_999);
    expect(fake.sendStarts).toHaveLength(0);
    await advance(1);
    await Promise.all([look, sent]);
    expect(starts(fake)).toEqual([5_000]);
  });
});

describe('quota hooks for a restarted child', () => {
  it('resumes counts from the snapshot', async () => {
    const sends = Array.from({ length: 20 }, (_, i) => START - HOUR / 2 + 1_000 * i);
    const { channel, fake, advance } = setup({ quota: { initial: { sends, lookups: [] } } });
    const result = channel.send(command());
    await advance(1);
    await expect(result).resolves.toMatchObject({ error: 'rate_limited', retryable: true });
    expect(fake.sendStarts).toHaveLength(0);
    expect(channel.quota().sends).toEqual(sends);
  });

  it('sends once the oldest restored send leaves the hour', async () => {
    const sends = Array.from({ length: 20 }, (_, i) => START - HOUR / 2 + 1_000 * i);
    const quota = { initial: { sends, lookups: [] } };
    const { channel, fake, advance } = setup({ quota, limits: { maxWaitMs: HOUR } });
    const result = channel.send(command());
    await advance(HOUR);
    await expect(result).resolves.toMatchObject({ status: 'sent' });
    expect(starts(fake)).toEqual([HOUR / 2]);
  });

  it('waits a full gap after the last restored call', async () => {
    const { channel, fake, advance } = setup({
      quota: { initial: { sends: [START - 1_000], lookups: [] } },
    });
    const sent = channel.send(command());
    await advance(3_999);
    expect(fake.sendStarts).toHaveLength(0);
    await advance(1);
    await sent;
    expect(starts(fake)).toEqual([4_000]);
  });

  it('reserves before each provider call and reports a pruned snapshot', async () => {
    const calls: string[] = [];
    const reserve = vi.fn((kind: string, at: number) => {
      calls.push(`reserve:${kind}:${at - START}`);
    });
    const old = START - 25 * HOUR;
    const { channel, fake, advance } = setup({
      quota: { initial: { sends: [old], lookups: [old] }, reserve },
    });
    fake.behaviour = (c) => {
      calls.push('send');
      return Promise.resolve(sentFor(c));
    };
    const sent = channel.send(command());
    await advance(1);
    await sent;
    expect(calls).toEqual(['reserve:send:0', 'send']);
    expect(channel.quota()).toEqual({ sends: [START], lookups: [] });
  });

  it('does not send when the reservation cannot be stored', async () => {
    const reserve = () => Promise.reject(new Error('redis down'));
    const { channel, fake, advance } = setup({ quota: { reserve } });
    const sent = channel.send(command());
    await advance(1);
    await expect(sent).resolves.toMatchObject({
      status: 'failed',
      error: 'temporary',
      retryable: true,
    });
    expect(fake.sendStarts).toHaveLength(0);
    expect(channel.quota().sends).toEqual([]);
  });
});

describe('failures are never retried here', () => {
  it('reports a synchronously throwing send as ambiguous and keeps the lane running', async () => {
    const { channel, fake, advance } = setup();
    fake.behaviour = (c) => {
      if (fake.sendStarts.length === 1) throw new Error('boom');
      return Promise.resolve(sentFor(c));
    };
    const sent = [channel.send(command()), channel.send(command())];
    await advance(HOUR);
    const results = await Promise.all(sent);
    expect(results.map((r) => r.status)).toEqual(['failed', 'sent']);
    expect(results[0]).toMatchObject({ error: 'unknown', retryable: false });
  });

  it('reports a thrown send as ambiguous (unknown, not retryable) after exactly one call', async () => {
    const { channel, fake, advance } = setup();
    fake.behaviour = () => Promise.reject(new Error('socket hang up'));
    const sent = channel.send(command());
    await advance(HOUR);
    await expect(sent).resolves.toMatchObject({
      status: 'failed',
      error: 'unknown',
      retryable: false,
    });
    expect(fake.sendStarts).toHaveLength(1);
    expect(channel.quota().sends).toHaveLength(1);
  });

  it('reports a timeout as ambiguous and keeps the lane busy until the call ends', async () => {
    const { channel, fake, advance } = setup();
    let finish!: () => void;
    fake.behaviour = (c) =>
      fake.sendStarts.length === 1
        ? new Promise((resolve) => (finish = () => resolve(sentFor(c))))
        : Promise.resolve(sentFor(c));
    const first = channel.send(command());
    const second = channel.send(command());
    await advance(DEFAULT_SEND_LIMITS.sendTimeoutMs);
    await expect(first).resolves.toMatchObject({ error: 'unknown', retryable: false });
    await advance(10 * 60_000);
    expect(fake.sendStarts).toHaveLength(1);
    finish();
    await advance(5_000);
    await expect(second).resolves.toMatchObject({ status: 'sent' });
    expect(fake.sendStarts).toHaveLength(2);
  });

  it('passes the channel result through unchanged and does not retry it', async () => {
    const { channel, fake, advance } = setup();
    fake.behaviour = (c) =>
      Promise.resolve({
        status: 'failed',
        tenantId: c.tenantId,
        channelAccountId: c.channelAccountId,
        externalMessageId: c.externalMessageId,
        error: 'temporary',
        retryable: true,
      });
    const sent = channel.send(command());
    await advance(HOUR);
    await expect(sent).resolves.toMatchObject({ error: 'temporary', retryable: true });
    expect(fake.sendStarts).toHaveLength(1);
  });
});

describe('guards', () => {
  it('rejects invalid commands and commands for another account before queueing', async () => {
    const { channel, fake } = setup();
    expect(() => channel.send({ ...command(), content: { type: 'text', text: '  ' } })).toThrow();
    await channel.start(account);
    expect(() =>
      channel.send({ ...command(), channelAccountId: '0190a6b2-0000-7000-8000-000000000009' }),
    ).toThrow(/another account/);
    expect(() =>
      channel.send({ ...command(), tenantId: '0190a6b2-0000-7000-8000-000000000009' }),
    ).toThrow(/another account/);
    expect(fake.sendStarts).toHaveLength(0);
  });

  it('close() fails waiting items as not_connected without a provider call', async () => {
    const { channel, fake, advance } = setup();
    const first = channel.send(command());
    const waiting = channel.send(command());
    const look = channel.lookup((c) => c.findUser('0901')).catch((e: unknown) => e);
    await advance(1);
    channel.close();
    await expect(first).resolves.toMatchObject({ status: 'sent' });
    await expect(waiting).resolves.toMatchObject({ error: 'not_connected', retryable: true });
    const closed = await look;
    expect(closed).toBeInstanceOf(LookupRejectedError);
    expect(closed).toMatchObject({ code: 'closed' });
    await expect(channel.send(command())).resolves.toMatchObject({ error: 'not_connected' });
    await advance(HOUR);
    expect(fake.sendStarts).toHaveLength(1);
    expect(fake.lookups).toBe(0);
  });
});
