import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type {
  AccountScope,
  MessagingChannel,
  PhoneLookupRequest,
  PhoneLookupResult,
  SendCommand,
  SendResult,
  SessionStatus,
} from '@spamkt/shared';
import { renderPortalCodeMessage } from '@spamkt/shared';
import { FakeChannel as SharedFakeChannel } from '@spamkt/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import type { ZaloProfile } from './profile.js';
import { DEFAULT_SEND_LIMITS, type QuotaKind, type SendLimits } from './send-limits.js';
import {
  AccountScopeError,
  createQueuedChannel,
  LookupRejectedError,
  type SendQueueOptions,
  type VerificationSend,
  type VerificationText,
} from './send-queue.js';

// Lets a test make windows.start() refuse (QuotaRefusedError) although the pass saw wait 0: the
// real windows never do that in a serial lane, so only a wrapper can reach that branch.
const refuseStarts = vi.hoisted(() => ({ next: 0 }));
vi.mock('./send-limits.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./send-limits.js')>();
  return {
    ...real,
    createSendWindows: (...args: Parameters<typeof real.createSendWindows>) => {
      const windows = real.createSendWindows(...args);
      return {
        ...windows,
        start: (kind: QuotaKind) => {
          if (refuseStarts.next > 0) {
            refuseStarts.next--;
            throw new real.QuotaRefusedError(kind, 1);
          }
          windows.start(kind);
        },
      };
    },
  };
});

const HOUR = 3_600_000;
const START = Date.UTC(2026, 9, 20, 2, 0, 0);
const tenantId = '0190a6b2-0000-7000-8000-000000000001';
const channelAccountId = '0190a6b2-0000-7000-8000-000000000002';
const account: AccountScope = { tenantId, channelAccountId, kind: 'zalo_personal' };
const lookupRequest = (phone = '0912345678'): PhoneLookupRequest => ({
  tenantId,
  channelAccountId,
  phone,
});
const foundFor = (phone = '+84912345678'): PhoneLookupResult => ({
  tenantId,
  channelAccountId,
  phone,
  status: 'found',
  uid: `uid-${phone}`,
  globalId: null,
});

type Priority = SendCommand['priority'];

const command = (
  priority: Priority = 'manual',
  text = 'xin chào',
  origin: SendCommand['origin'] = priority === 'campaign' ? 'campaign' : 'staff',
): SendCommand => ({
  tenantId,
  channelAccountId,
  externalMessageId: randomUUID(),
  origin,
  priority,
  threadType: 'user',
  threadId: '123456789',
  content: { type: 'text', text },
  quoteMsgId: null,
});

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

/** Fake clock (monotonic and wall read the same value) whose sleeps end only as time advances. */
function fakeTime(randomValue = 0) {
  let now = START;
  const sleeps: { until: number; resolve: () => void }[] = [];
  const signals: AbortSignal[] = [];
  const deps = {
    now: () => now,
    wall: () => now,
    // Like node:timers/promises: an aborted sleep rejects at once and no longer holds a timer.
    sleep: (ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        const entry = { until: now + ms, resolve };
        sleeps.push(entry);
        if (!signal) return;
        signals.push(signal);
        signal.addEventListener('abort', () => {
          sleeps.splice(sleeps.indexOf(entry), 1);
          reject(new Error('aborted'));
        });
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
  return { deps, advance, at: () => now, sleeps, signals };
}

/** In-memory channel that records when each send started; never talks to Zalo. */
class FakeChannel implements MessagingChannel {
  readonly kind = 'zalo_personal' as const;
  readonly sendStarts: { at: number; command: SendCommand }[] = [];
  lookups = 0;
  connected = true;
  findUserArgs: unknown[][] = [];
  lookupBehaviour: (phone: string) => Promise<string> = (phone) => Promise.resolve(`uid-${phone}`);
  profileArgs: string[] = [];
  profileBehaviour: (uid: string) => Promise<ZaloProfile | null> = (uid) =>
    Promise.resolve({
      phone: '+84912345678',
      globalId: `G-${uid}`,
      avatarUrl: null,
      displayName: null,
    });
  startBehaviour = () => Promise.resolve();
  /** What the provider was asked, in call order: send, verify, lookup, profile. */
  trace: string[] = [];
  readonly verifications: { at: number; v: VerificationText }[] = [];
  verifyBehaviour: (v: VerificationText) => Promise<SendResult> = (v) =>
    Promise.resolve({
      status: 'sent',
      tenantId: v.tenantId,
      channelAccountId: v.channelAccountId,
      externalMessageId: v.requestId,
      externalEventId: 'verify-msg',
      cliMsgId: null,
      sentAt: new Date(this.clock()).toISOString(),
    });
  behaviour: (c: SendCommand) => Promise<SendResult> = (c) =>
    Promise.resolve({
      status: 'sent',
      tenantId: c.tenantId,
      channelAccountId: c.channelAccountId,
      externalMessageId: c.externalMessageId,
      externalEventId: `msg-${this.sendStarts.length}`,
      cliMsgId: null,
      sentAt: new Date(this.clock()).toISOString(),
    });
  constructor(private readonly clock: () => number) {}
  start = () => this.startBehaviour();
  stop = () => Promise.resolve();
  onEvent = () => () => undefined;
  downloadMedia = () => Promise.reject(new Error('not used'));
  status = (): SessionStatus | null => ({
    tenantId,
    channelAccountId,
    state: this.connected ? 'connected' : 'disconnected',
    selfUid: null,
    reason: null,
    closeCode: null,
    lastProbeAt: new Date(START).toISOString(),
    at: new Date(START).toISOString(),
  });
  send(c: SendCommand): Promise<SendResult> {
    this.sendStarts.push({ at: this.clock(), command: c });
    this.trace.push('send');
    return this.behaviour(c);
  }
  sendVerification(v: VerificationText): Promise<SendResult> {
    this.verifications.push({ at: this.clock(), v });
    this.trace.push('verify');
    return this.verifyBehaviour(v);
  }
  findUser(...args: [string]): Promise<string> {
    this.lookups++;
    this.trace.push('lookup');
    this.findUserArgs.push(args);
    return this.lookupBehaviour(args[0]);
  }
  async lookup(request: PhoneLookupRequest): Promise<PhoneLookupResult> {
    const uid = await this.findUser(request.phone);
    return { ...request, status: 'found', uid, globalId: null };
  }
  async getProfiles(uids: string[]) {
    const found = await Promise.all(uids.map(async (uid) => [uid, await this.getProfile(uid)]));
    return found.flatMap(([uid, profile]) =>
      profile ? [{ uid: uid as string, profile: profile as ZaloProfile }] : [],
    );
  }
  getProfile(uid: string): Promise<ZaloProfile | null> {
    this.profileArgs.push(uid);
    this.trace.push('profile');
    return this.profileBehaviour(uid);
  }
}

async function setup(
  opts: { random?: number; start?: boolean } & Omit<SendQueueOptions, 'limits'> & {
      limits?: Partial<SendLimits>;
    } = {},
) {
  const time = fakeTime(opts.random ?? 0);
  let fake: FakeChannel | undefined;
  const create = vi.fn(() => (fake = new FakeChannel(time.deps.now)));
  const channel = createQueuedChannel(create, time.deps, {
    limits: opts.limits,
    quota: opts.quota,
    onStall: opts.onStall,
  });
  if (opts.start !== false) await channel.start(account);
  return { ...time, channel, fake: fake!, create };
}

const starts = (fake: FakeChannel) => fake.sendStarts.map((s) => s.at - START);
/** A16 gap with zero jitter. */
const GAP = DEFAULT_SEND_LIMITS.minGapMs;

describe('createQueuedChannel: one serial lane per account', () => {
  it('builds the raw channel itself, once, and never returns it or its methods', async () => {
    const { channel, fake, create } = await setup();
    expect(create).toHaveBeenCalledTimes(1);
    expect(channel.send).not.toBe(fake.send);
    expect(Object.values(channel)).not.toContain(fake);
    expect(Object.values(channel)).not.toContain(fake.findUser);
  });

  it('never imports the Zalo SDK', () => {
    const source = readFileSync(new URL('./send-queue.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/zca-js/);
  });

  it('runs one provider call at a time (concurrency 1)', async () => {
    const { channel, fake, advance } = await setup();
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
    { random: 0, gap: 2_000 },
    { random: 0.5, gap: 2_500 },
    { random: 0.9999, gap: 2_999 },
  ])('spaces calls by minGap + jitter (random=$random → $gap ms)', async ({ random, gap }) => {
    const { channel, fake, advance } = await setup({ random });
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
    const { channel, fake, advance } = await setup();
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
    const { channel, fake, advance } = await setup();
    const sent = [channel.send(command('campaign', 'c1')), channel.send(command('campaign', 'c2'))];
    await advance(GAP / 2);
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
  cliMsgId: null,
  sentAt: new Date(START).toISOString(),
});

describe('rolling limits', () => {
  it.each(['bad', '', '0901', '+999123456789'])(
    'validates %j before quota or provider work',
    async (phone) => {
      const reserve = vi.fn();
      const { channel, fake } = await setup({ quota: { reserve } });
      await expect(channel.lookup(lookupRequest(phone))).rejects.toThrow();
      expect(reserve).not.toHaveBeenCalled();
      expect(channel.quota().lookups).toEqual([]);
      expect(fake.lookups).toBe(0);
    },
  );

  it.each(['tenantId', 'channelAccountId'] as const)(
    'rejects a foreign %s before reserving',
    async (key) => {
      const reserve = vi.fn();
      const { channel, fake } = await setup({ quota: { reserve } });
      await expect(channel.lookup({ ...lookupRequest(), [key]: randomUUID() })).rejects.toThrow(
        /another account/,
      );
      expect(reserve).not.toHaveBeenCalled();
      expect(fake.lookups).toBe(0);
    },
  );

  it.each(['not_found', 'blocked', 'rate_limited', 'not_connected'] as const)(
    'preserves %s as a typed outcome without retrying',
    async (status) => {
      const { channel, fake, advance } = await setup();
      const result: PhoneLookupResult = { ...lookupRequest('+84912345678'), status };
      fake.lookup = vi.fn(async () => result);
      const found = channel.lookup(lookupRequest());
      await advance(1);
      await expect(found).resolves.toEqual(result);
      expect(fake.lookup).toHaveBeenCalledTimes(1);
      expect(channel.quota().lookups).toEqual([START]);
    },
  );

  it.each([
    { tenantId: randomUUID() },
    { channelAccountId: randomUUID() },
    { phone: '+16502530000' },
    { uid: '' },
    { status: 'garbage' },
  ])('does not forward a malformed or mismatched provider result %j', async (override) => {
    const { channel, fake, advance } = await setup();
    fake.lookup = async () => ({ ...foundFor(), ...override }) as PhoneLookupResult;
    const found = channel.lookup(lookupRequest());
    await advance(1);
    await expect(found).resolves.toEqual({
      ...lookupRequest('+84912345678'),
      status: 'failed',
      reason: 'malformed_result',
    });
  });

  it('reserves lookup quota before provider I/O and restores the durable reservation on restart', async () => {
    const persisted: number[] = [];
    const reserve = vi.fn((lists: readonly string[], at: number) => {
      expect(lists).toEqual(['lookups']);
      persisted.push(at);
    });
    const first = await setup({ quota: { reserve } });
    const lookup = first.fake.lookup.bind(first.fake);
    first.fake.lookup = (request) => {
      expect(persisted).toHaveLength(first.fake.lookups + 1);
      return lookup(request);
    };
    const pending = Array.from({ length: 30 }, () => first.channel.lookup(lookupRequest()));
    await first.advance(30 * GAP);
    expect((await Promise.all(pending)).every((r) => r.status === 'found')).toBe(true);
    expect(persisted).toHaveLength(30);
    await first.channel.close();
    const restarted = await setup({
      quota: { initial: { sends: [], bulk: [], lookups: persisted } },
    });
    const refused = restarted.channel.lookup(lookupRequest());
    await restarted.advance(1);
    await expect(refused).resolves.toMatchObject({ status: 'rate_limited' });
    expect(restarted.fake.lookups).toBe(0);
  });

  it('maps reservation-storage failure to quota_unavailable with no provider call', async () => {
    const reserve = () => Promise.reject(new Error('storage secret 0912345678'));
    const { channel, fake, advance } = await setup({ quota: { reserve } });
    const found = channel.lookup(lookupRequest());
    await advance(1);
    await expect(found).resolves.toEqual({
      ...lookupRequest('+84912345678'),
      status: 'failed',
      reason: 'quota_unavailable',
    });
    expect(fake.lookups).toBe(0);
    expect(channel.quota().lookups).toEqual([]);
  });

  it('ignores a late lookup success after timeout and keeps later lookups disconnected', async () => {
    const { channel, fake, advance } = await setup();
    const late = Promise.withResolvers<string>();
    fake.lookupBehaviour = () => late.promise;
    const found = channel.lookup(lookupRequest());
    await advance(DEFAULT_SEND_LIMITS.sendTimeoutMs);
    await expect(found).resolves.toMatchObject({ status: 'failed', reason: 'timeout' });
    late.resolve('late-uid');
    await advance(1);
    await expect(channel.lookup(lookupRequest())).resolves.toMatchObject({
      status: 'not_connected',
    });
    expect(fake.lookups).toBe(1);
    expect(channel.stalled()).toBe(true);
  });

  it('holds the 21st send of a re-imposed hour ceiling until the first slot expires', async () => {
    const limits = { sendsPerHour: 20, maxWaitMs: 2 * HOUR };
    const { channel, fake, advance } = await setup({ limits });
    const sent = Array.from({ length: 21 }, () => channel.send(command()));
    await advance(2 * HOUR);
    await Promise.all(sent);
    const at = starts(fake);
    expect(at).toHaveLength(21);
    expect(at[19]).toBe(19 * 2_000);
    expect(at[20]).toBe(HOUR);
    for (let i = 20; i < at.length; i++) {
      expect(at.filter((t) => t > at[i]! - HOUR && t <= at[i]!).length).toBeLessThanOrEqual(20);
    }
  });

  it('fails rate_limited (retryable, no provider call) when the wait passes maxWaitMs', async () => {
    const { channel, fake, advance } = await setup({
      limits: { sendsPerHour: 20, maxWaitMs: HOUR / 2 },
    });
    const sent = Array.from({ length: 21 }, () => channel.send(command()));
    await advance(HOUR / 2);
    const results = await Promise.all(sent);
    expect(fake.sendStarts).toHaveLength(20);
    expect(results[20]).toMatchObject({ status: 'failed', error: 'rate_limited', retryable: true });
  });

  it('enforces the per-day ceiling across hours', async () => {
    const { channel, fake, advance } = await setup({ limits: { sendsPerDay: 3 } });
    const sent = Array.from({ length: 4 }, () => channel.send(command()));
    await advance(HOUR);
    const results = await Promise.all(sent);
    expect(fake.sendStarts).toHaveLength(3);
    expect(results[3]).toMatchObject({ error: 'rate_limited', retryable: true });
  });

  it('allows 30 lookups an hour, rejects the 31st, and the lookup cannot send', async () => {
    const { channel, fake, advance } = await setup();
    const found = Array.from({ length: 31 }, () => channel.lookup(lookupRequest()));
    const all = Promise.allSettled(found);
    await advance(HOUR / 2);
    const settled = await all;
    expect(fake.lookups).toBe(30);
    expect(settled[0]).toEqual({ status: 'fulfilled', value: foundFor() });
    const last = settled[30];
    expect(last).toEqual({
      status: 'fulfilled',
      value: { ...lookupRequest('+84912345678'), status: 'rate_limited' },
    });
  });

  it('gives a lookup only findUser(phone): no task, no channel, no send', async () => {
    const { channel, fake, advance } = await setup();
    const typeOnly = () => {
      // @ts-expect-error lookup takes a phone number, never a task that could reach the channel
      void channel.lookup((c: MessagingChannel) => c.send(command()));
    };
    expect(typeOnly).toBeTypeOf('function');
    const found = channel.lookup(lookupRequest());
    await advance(1);
    await expect(found).resolves.toEqual(foundFor());
    expect(fake.findUserArgs).toEqual([['+84912345678']]);
    expect(fake.sendStarts).toHaveLength(0);
  });

  it('shares the gap between lookups and sends', async () => {
    const { channel, fake, advance } = await setup();
    const look = channel.lookup(lookupRequest());
    const sent = channel.send(command());
    await advance(GAP - 1);
    expect(fake.sendStarts).toHaveLength(0);
    await advance(1);
    await Promise.all([look, sent]);
    expect(starts(fake)).toEqual([GAP]);
  });
});

describe('quota hooks for a restarted child', () => {
  it('resumes counts from the snapshot', async () => {
    const sends = Array.from({ length: 20 }, (_, i) => START - HOUR / 2 + 1_000 * i);
    const { channel, fake, advance } = await setup({
      quota: { initial: { sends, bulk: [], lookups: [] } },
      limits: { sendsPerHour: 20 },
    });
    const result = channel.send(command());
    await advance(1);
    await expect(result).resolves.toMatchObject({ error: 'rate_limited', retryable: true });
    expect(fake.sendStarts).toHaveLength(0);
    expect(channel.quota().sends).toEqual(sends);
  });

  it('sends once the oldest restored send leaves the hour', async () => {
    const sends = Array.from({ length: 20 }, (_, i) => START - HOUR / 2 + 1_000 * i);
    const quota = { initial: { sends, bulk: [], lookups: [] } };
    const limits = { sendsPerHour: 20, maxWaitMs: HOUR };
    const { channel, fake, advance } = await setup({ quota, limits });
    const result = channel.send(command());
    await advance(HOUR);
    await expect(result).resolves.toMatchObject({ status: 'sent' });
    expect(starts(fake)).toEqual([HOUR / 2]);
  });

  it('counts the first gap from the restart when the last restored call may just have ended', async () => {
    const { channel, fake, advance } = await setup({
      quota: { initial: { sends: [START - 1_000], bulk: [], lookups: [] } },
    });
    const sent = channel.send(command());
    await advance(GAP - 1);
    expect(fake.sendStarts).toHaveLength(0);
    await advance(1);
    await sent;
    expect(starts(fake)).toEqual([GAP]);
  });

  it('reserves before each provider call and reports a pruned snapshot', async () => {
    const calls: string[] = [];
    const reserve = vi.fn((lists: readonly string[], at: number) => {
      calls.push(`reserve:${lists.join('+')}:${at - START}`);
    });
    const old = START - 25 * HOUR;
    const { channel, fake, advance } = await setup({
      quota: { initial: { sends: [old], bulk: [], lookups: [old] }, reserve },
    });
    fake.behaviour = (c) => {
      calls.push('send');
      return Promise.resolve(sentFor(c));
    };
    const sent = channel.send(command());
    await advance(1);
    await sent;
    // The stamp is the latest the call may start, so the persisted slot never expires early.
    expect(calls).toEqual([`reserve:sends:${DEFAULT_SEND_LIMITS.sendTimeoutMs}`, 'send']);
    expect(channel.quota()).toEqual({ sends: [START], bulk: [], lookups: [], profiles: [] });
  });

  it('does not send when the reservation cannot be stored', async () => {
    const reserve = () => Promise.reject(new Error('redis down'));
    const { channel, fake, advance } = await setup({ quota: { reserve } });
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
    const { channel, fake, advance } = await setup();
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
    // A re-imposed day ceiling keeps the start in quota() past the hour advanced below (A16 keeps
    // only the newest start, for one hour; an hour ceiling drops it at exactly one hour).
    const { channel, fake, advance } = await setup({ limits: { sendsPerDay: 20 } });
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

  it('reports a timeout as ambiguous and stalls the lane for good, even after the call ends', async () => {
    const onStall = vi.fn();
    const { channel, fake, advance } = await setup({ onStall });
    let finish!: () => void;
    fake.behaviour = (c) =>
      fake.sendStarts.length === 1
        ? new Promise((resolve) => (finish = () => resolve(sentFor(c))))
        : Promise.resolve(sentFor(c));
    const first = channel.send(command());
    const second = channel.send(command());
    await advance(DEFAULT_SEND_LIMITS.sendTimeoutMs);
    await expect(first).resolves.toMatchObject({ error: 'unknown', retryable: false });
    // Never a second call while the first may still reach Zalo; nothing waits forever either.
    await expect(second).resolves.toMatchObject({ error: 'not_connected', retryable: true });
    expect(channel.stalled()).toBe(true);
    expect(onStall).toHaveBeenCalledTimes(1);
    await expect(channel.send(command())).resolves.toMatchObject({ error: 'not_connected' });
    await expect(channel.lookup(lookupRequest())).resolves.toMatchObject({
      status: 'not_connected',
    });
    await advance(10 * 60_000);
    expect(fake.sendStarts).toHaveLength(1);
    expect(fake.lookups).toBe(0);
    // Its late settlement reopens nothing: the session is suspect until the child is replaced.
    finish();
    await advance(1);
    expect(channel.stalled()).toBe(true);
    const third = channel.send(command());
    await advance(HOUR);
    await expect(third).resolves.toMatchObject({ error: 'not_connected', retryable: true });
    await expect(channel.start(account)).rejects.toThrow(/stalled/);
    expect(fake.sendStarts).toHaveLength(1);
    expect(onStall).toHaveBeenCalledTimes(1);
  });

  it('times out a hung lookup the same way instead of blocking the lane', async () => {
    const onStall = vi.fn();
    const { channel, fake, advance } = await setup({ onStall });
    fake.lookupBehaviour = () => new Promise<string>(() => undefined);
    const found = channel.lookup(lookupRequest());
    const rejected = expect(found).resolves.toMatchObject({ status: 'failed', reason: 'timeout' });
    const sent = channel.send(command());
    await advance(DEFAULT_SEND_LIMITS.sendTimeoutMs);
    await rejected;
    await expect(sent).resolves.toMatchObject({ error: 'not_connected', retryable: true });
    expect(onStall).toHaveBeenCalledTimes(1);
    expect(fake.sendStarts).toHaveLength(0);
  });

  it('cancels the timeout timer when the call settles first', async () => {
    const { channel, advance, sleeps, signals } = await setup();
    const sent = channel.send(command());
    await advance(1);
    await sent;
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(sleeps.filter((s) => s.until >= START + DEFAULT_SEND_LIMITS.sendTimeoutMs)).toEqual([]);
  });

  it('passes the channel result through unchanged and does not retry it', async () => {
    const { channel, fake, advance } = await setup();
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
  it('rejects invalid commands and commands for another account (a rejected promise, no throw)', async () => {
    const { channel, fake } = await setup();
    const invalid = { ...command(), content: { type: 'text' as const, text: '  ' } };
    let pending: Promise<SendResult> | undefined;
    expect(() => (pending = channel.send(invalid))).not.toThrow();
    await expect(pending).rejects.toThrow();
    await expect(
      channel.send({ ...command(), channelAccountId: '0190a6b2-0000-7000-8000-000000000009' }),
    ).rejects.toThrow(/another account/);
    await expect(
      channel.send({ ...command(), tenantId: '0190a6b2-0000-7000-8000-000000000009' }),
    ).rejects.toThrow(/another account/);
    expect(fake.sendStarts).toHaveLength(0);
  });

  it('refuses every command until start() succeeds (not_connected, retryable, no call)', async () => {
    const { channel, fake, advance } = await setup({ start: false });
    fake.startBehaviour = () => Promise.reject(new Error('login failed'));
    await expect(channel.start(account)).rejects.toThrow('login failed');
    const other = { ...command(), channelAccountId: '0190a6b2-0000-7000-8000-000000000009' };
    await expect(channel.send(other)).resolves.toMatchObject({
      status: 'failed',
      error: 'not_connected',
      retryable: true,
    });
    await expect(channel.lookup(lookupRequest())).resolves.toMatchObject({
      status: 'not_connected',
    });
    fake.startBehaviour = () => Promise.resolve();
    await channel.start(account);
    await expect(channel.send(other)).rejects.toThrow(/another account/);
    const otherScope = { ...account, channelAccountId: other.channelAccountId };
    await expect(channel.start(otherScope)).rejects.toThrow(/another account/);
    await advance(HOUR);
    expect(fake.sendStarts).toHaveLength(0);
    expect(fake.lookups).toBe(0);
  });

  it('reports a disconnected session as not_connected (retryable) without reserving or calling', async () => {
    const reserve = vi.fn();
    const { channel, fake, advance } = await setup({ quota: { reserve } });
    fake.connected = false;
    const sent = channel.send(command());
    await advance(1);
    await expect(sent).resolves.toMatchObject({ error: 'not_connected', retryable: true });
    expect(reserve).not.toHaveBeenCalled();
    expect(fake.sendStarts).toHaveLength(0);
  });

  it('puts a campaign-origin command in the campaign lane whatever priority it claims', async () => {
    const { channel, fake, advance } = await setup();
    const sent = [
      channel.send(command('manual', 'm0')),
      channel.send(command('manual', 'x', 'campaign')),
      channel.send(command('reminder', 'y', 'campaign')),
      channel.send(command('campaign', 'c')),
      channel.send(command('reminder', 'r')),
      channel.send(command('manual', 'm1')),
    ];
    await advance(HOUR);
    await Promise.all(sent);
    expect(fake.sendStarts.map((s) => (s.command.content as { text: string }).text)).toEqual([
      'm0',
      'm1',
      'r',
      'x',
      'y',
      'c',
    ]);
  });

  it('never calls the provider for an item taken off the lane when close() runs during reserve', async () => {
    let release!: () => void;
    const reserve = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const { channel, fake, advance } = await setup({ quota: { reserve } });
    const sent = channel.send(command());
    await advance(1);
    expect(reserve).toHaveBeenCalledTimes(1);
    channel.close();
    release();
    await expect(sent).resolves.toMatchObject({ error: 'not_connected', retryable: true });
    await advance(HOUR);
    expect(fake.sendStarts).toHaveLength(0);
  });

  it('never calls findUser after close() during the reservation either', async () => {
    let release!: () => void;
    const reserve = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const { channel, fake, advance } = await setup({ quota: { reserve } });
    const found = channel.lookup(lookupRequest());
    await advance(1);
    channel.close();
    release();
    expect(await found).toMatchObject({ status: 'not_connected' });
    expect(fake.lookups).toBe(0);
  });

  it('close() fails waiting items as not_connected without a provider call', async () => {
    const { channel, fake, advance } = await setup();
    const first = channel.send(command());
    const waiting = channel.send(command());
    const look = channel.lookup(lookupRequest());
    await advance(1);
    channel.close();
    await expect(first).resolves.toMatchObject({ status: 'sent' });
    await expect(waiting).resolves.toMatchObject({ error: 'not_connected', retryable: true });
    const closed = await look;
    expect(closed).toMatchObject({ status: 'not_connected' });
    await expect(channel.send(command())).resolves.toMatchObject({ error: 'not_connected' });
    await advance(HOUR);
    expect(fake.sendStarts).toHaveLength(1);
    expect(fake.lookups).toBe(0);
  });
});

describe('limits and snapshots are checked at construction', () => {
  it.each([
    { sendsPerHour: 0 },
    { maxWaitMs: 3_000 },
    { sendsPerHour: 1_001 },
    { minGapMs: 1_000 },
    { sendTimeoutMs: 3_000_000_000 },
  ])('refuses %o before the channel exists', (limits) => {
    const time = fakeTime();
    const create = vi.fn(() => new FakeChannel(time.deps.now));
    expect(() => createQueuedChannel(create, time.deps, { limits })).toThrow(RangeError);
    expect(create).not.toHaveBeenCalled();
  });

  it('counts malformed snapshot entries as starts now instead of refusing to start', () => {
    const time = fakeTime();
    const create = vi.fn(() => new FakeChannel(time.deps.now));
    const sends = [START, Number.NaN, null as never];
    const quota = { initial: { sends, bulk: [], lookups: [] } };
    const limits = { sendsPerHour: 20 };
    const channel = createQueuedChannel(create, time.deps, { quota, limits });
    expect(channel.quota()).toEqual({
      sends: [START, START, START],
      bulk: [],
      lookups: [],
      profiles: [],
    });
  });
});

describe('restored snapshots and mixed kinds', () => {
  it('sorts an unsorted snapshot, so the 21st send still waits for the oldest slot', async () => {
    const sends = Array.from({ length: 20 }, (_, i) => START - HOUR / 2 + 1_000 * i).reverse();
    const quota = { initial: { sends, bulk: [], lookups: [] } };
    const limits = { sendsPerHour: 20, maxWaitMs: HOUR };
    const { channel, fake, advance } = await setup({ quota, limits });
    expect(channel.quota().sends).toEqual([...sends].sort((a, b) => a - b));
    const result = channel.send(command());
    await advance(HOUR);
    await expect(result).resolves.toMatchObject({ status: 'sent' });
    expect(starts(fake)).toEqual([HOUR / 2]);
  });

  it('counts a restored time from the future as now (clock stepped back)', async () => {
    const sends = Array.from({ length: 20 }, () => START + HOUR);
    const { channel, fake, advance } = await setup({
      quota: { initial: { sends, bulk: [], lookups: [] } },
      limits: { sendsPerHour: 20 },
    });
    const result = channel.send(command());
    await advance(1);
    await expect(result).resolves.toMatchObject({ error: 'rate_limited' });
    expect(fake.sendStarts).toHaveLength(0);
    expect(channel.quota().sends).toEqual(Array.from({ length: 20 }, () => START));
  });

  it('lets a send pass a lookup that waits for its own window', async () => {
    // Thirty lookups in the hour; the oldest expires 30 s from now.
    const lookups = Array.from({ length: 30 }, (_, i) => START - HOUR + 30_000 + 1_000 * i);
    const { channel, fake, advance } = await setup({
      quota: { initial: { sends: [], bulk: [], lookups } },
    });
    const found = channel.lookup(lookupRequest());
    const sent = channel.send(command());
    await advance(1);
    await expect(sent).resolves.toMatchObject({ status: 'sent' });
    expect(starts(fake)).toEqual([0]);
    expect(fake.lookups).toBe(0);
    await advance(30_000);
    await expect(found).resolves.toEqual(foundFor());
  });
});

describe('review round 2: exception safety, scope and result checks', () => {
  const text = (fake: FakeChannel) =>
    fake.sendStarts.map((s) => (s.command.content as { text: string }).text);

  it('settles an item as not_connected when status() throws, and keeps the lane running', async () => {
    const reserve = vi.fn();
    const { channel, fake, advance } = await setup({ quota: { reserve } });
    const status = fake.status;
    fake.status = () => {
      throw new Error('session torn down');
    };
    const first = channel.send(command());
    await advance(1);
    await expect(first).resolves.toMatchObject({ error: 'not_connected', retryable: true });
    expect(reserve).not.toHaveBeenCalled();
    fake.status = status;
    const second = channel.send(command());
    await advance(1);
    await expect(second).resolves.toMatchObject({ status: 'sent' });
    expect(fake.sendStarts).toHaveLength(1);
  });

  it('checks the session again after the reservation: a drop meanwhile is retryable, no call', async () => {
    let release!: () => void;
    const reserve = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const { channel, fake, advance } = await setup({ quota: { reserve } });
    const sent = channel.send(command());
    const found = channel.lookup(lookupRequest());
    await advance(1);
    fake.connected = false;
    release();
    await expect(sent).resolves.toMatchObject({ error: 'not_connected', retryable: true });
    await advance(1);
    release();
    expect(await found).toMatchObject({ status: 'not_connected' });
    expect(fake.sendStarts).toHaveLength(0);
    expect(fake.lookups).toBe(0);
    expect(channel.quota()).toEqual({ sends: [], bulk: [], lookups: [], profiles: [] });
  });

  it('treats a reserve that throws synchronously like a failed reservation', async () => {
    let fail = true;
    const reserve = () => {
      if (fail) throw new Error('redis down');
    };
    const { channel, fake, advance } = await setup({ quota: { reserve } });
    const first = channel.send(command());
    await advance(1);
    await expect(first).resolves.toMatchObject({ error: 'temporary', retryable: true });
    fail = false;
    const second = channel.send(command());
    await advance(1);
    await expect(second).resolves.toMatchObject({ status: 'sent' });
    expect(fake.sendStarts).toHaveLength(1);
  });

  it('stays stalled when onStall throws, and the late result is ignored', async () => {
    const onStall = vi.fn(() => {
      throw new Error('supervisor down');
    });
    const { channel, fake, advance } = await setup({ onStall });
    let finish!: () => void;
    fake.behaviour = (c) =>
      fake.sendStarts.length === 1
        ? new Promise((resolve) => (finish = () => resolve(sentFor(c))))
        : Promise.resolve(sentFor(c));
    const first = channel.send(command());
    await advance(DEFAULT_SEND_LIMITS.sendTimeoutMs);
    await expect(first).resolves.toMatchObject({ error: 'unknown', retryable: false });
    expect(onStall).toHaveBeenCalledTimes(1);
    expect(channel.stalled()).toBe(true);
    finish();
    await advance(1);
    expect(channel.stalled()).toBe(true);
    const next = channel.send(command());
    await advance(10_000);
    await expect(next).resolves.toMatchObject({ error: 'not_connected', retryable: true });
    expect(fake.sendStarts).toHaveLength(1);
  });

  it('takes the longest jitter when the RNG throws, and keeps sending', async () => {
    const { channel, fake, advance, deps } = await setup();
    deps.random = () => {
      throw new Error('rng broken');
    };
    const sent = [channel.send(command()), channel.send(command())];
    await advance(HOUR);
    await expect(Promise.all(sent)).resolves.toMatchObject([
      { status: 'sent' },
      { status: 'sent' },
    ]);
    const longest = DEFAULT_SEND_LIMITS.minGapMs + DEFAULT_SEND_LIMITS.jitterMs - 1;
    expect(starts(fake)).toEqual([0, longest]);
  });

  it('bounds the total time in queue: a campaign starved by manual sends fails rate_limited', async () => {
    const { channel, fake, advance } = await setup();
    // Enough staff sends, one gap apart, to keep the campaign queued past maxWaitMs.
    const n = DEFAULT_SEND_LIMITS.maxWaitMs / GAP;
    const sent = [channel.send(command('manual', 'm0'))];
    const campaign = channel.send(command('campaign', 'c'));
    for (let i = 1; i <= n; i++) sent.push(channel.send(command('manual', `m${i}`)));
    await advance(HOUR);
    await expect(campaign).resolves.toMatchObject({
      status: 'failed',
      error: 'rate_limited',
      retryable: true,
    });
    await Promise.all(sent);
    expect(text(fake)).toEqual(Array.from({ length: n + 1 }, (_, i) => `m${i}`));
    expect(starts(fake).at(-1)).toBe(60_000);
  });

  it('refuses to rebind to the same account id under another tenant', async () => {
    const { channel, fake } = await setup();
    const otherTenant = { ...account, tenantId: '0190a6b2-0000-7000-8000-000000000009' };
    await expect(channel.start(otherTenant)).rejects.toThrow(/another account/);
    await expect(channel.send({ ...command(), tenantId: otherTenant.tenantId })).rejects.toThrow(
      /another account/,
    );
    await expect(channel.start(account)).resolves.toBeUndefined();
    expect(fake.sendStarts).toHaveLength(0);
  });

  it.each([
    ['another message id', (r: SendResult) => ({ ...r, externalMessageId: randomUUID() })],
    ['another tenant', (r: SendResult) => ({ ...r, tenantId: randomUUID() })],
    ['another account', (r: SendResult) => ({ ...r, channelAccountId: randomUUID() })],
    // A missing sentAt is tolerated since #44 final (a successful send always parses).
    ['a malformed result', (r: SendResult) => ({ ...r, status: 'bogus' })],
    ['no result', () => undefined],
  ])('reports a channel result about %s as unknown, never forwarding it', async (_, mangle) => {
    const { channel, fake, advance } = await setup();
    fake.behaviour = (c) => Promise.resolve(mangle(sentFor(c)) as SendResult);
    const cmd = command();
    const sent = channel.send(cmd);
    await advance(1);
    await expect(sent).resolves.toEqual({
      status: 'failed',
      tenantId,
      channelAccountId,
      externalMessageId: cmd.externalMessageId,
      error: 'unknown',
      retryable: false,
    });
  });

  it('close() aborts the pump while it sleeps on a window', async () => {
    const { channel, advance, sleeps, signals } = await setup();
    const sent = [channel.send(command()), channel.send(command())];
    await advance(1);
    expect(sleeps.length).toBeGreaterThan(0);
    channel.close();
    await Promise.all(sent);
    await advance(0);
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(sleeps).toEqual([]);
  });
});

describe("owner's fix round (20/10)", () => {
  const text = (fake: FakeChannel) =>
    fake.sendStarts.map((s) => (s.command.content as { text: string }).text);

  describe('staff replies first, no share and no general ceiling (A16)', () => {
    it('sends 25 staff replies within 25 gaps, none rate_limited', async () => {
      const { channel, fake, advance } = await setup({ random: 0.9999 });
      const sent = Array.from({ length: 25 }, (_, i) => channel.send(command('manual', `m${i}`)));
      await advance(25 * 3_000);
      expect(fake.sendStarts).toHaveLength(25);
      const results = await Promise.all(sent);
      expect(results.filter((r) => r.status !== 'sent')).toEqual([]);
    });

    it('runs a staff reply right after the call in flight, ahead of 100 queued campaign sends', async () => {
      const { channel, fake, advance } = await setup();
      let release!: () => void;
      fake.behaviour = (c) =>
        fake.sendStarts.length === 1
          ? new Promise((resolve) => (release = () => resolve(sentFor(c))))
          : Promise.resolve(sentFor(c));
      const bulk = Array.from({ length: 100 }, (_, i) =>
        channel.send(command('campaign', `c${i}`)),
      );
      await advance(1);
      expect(text(fake)).toEqual(['c0']);
      const reply = channel.send(command('manual', 'm'));
      release();
      await advance(GAP);
      await expect(reply).resolves.toMatchObject({ status: 'sent' });
      expect(text(fake)).toEqual(['c0', 'm']);
      await advance(HOUR);
      const results = await Promise.all(bulk);
      // Campaign sends wait their turn; one that waits past maxWaitMs is only retryable.
      for (const r of results.filter((x) => x.status !== 'sent')) {
        expect(r).toMatchObject({ error: 'rate_limited', retryable: true });
      }
    });
  });

  describe('lookups have their own lane after staff sends (3a)', () => {
    it('never pushes a staff reply back behind a burst of lookups', async () => {
      const { channel, fake, advance } = await setup();
      const found = Array.from({ length: 8 }, () => channel.lookup(lookupRequest()));
      const reply = channel.send(command('manual', 'reply'));
      await advance(GAP);
      // Only the lookup already running went first; the reply took the next gap.
      await expect(reply).resolves.toMatchObject({ status: 'sent' });
      expect(starts(fake)).toEqual([GAP]);
      expect(fake.lookups).toBe(1);
      await advance(HOUR);
      await Promise.all(found);
      expect(fake.lookups).toBe(8);
    });

    it('waits while a staff send is queued, even one held by the send window', async () => {
      // The hour is full; its oldest send expires 3 s from now.
      const sends = Array.from({ length: 20 }, (_, i) => START - HOUR + 3_000 + 1_000 * i);
      const { channel, fake, advance } = await setup({
        quota: { initial: { sends, bulk: [], lookups: [] } },
        limits: { sendsPerHour: 20 },
      });
      const reply = channel.send(command('manual', 'reply'));
      const found = channel.lookup(lookupRequest());
      await advance(2_999);
      expect(fake.lookups).toBe(0);
      await advance(1);
      await expect(reply).resolves.toMatchObject({ status: 'sent' });
      expect(starts(fake)).toEqual([3_000]);
      await advance(5_000);
      await expect(found).resolves.toEqual(foundFor());
    });

    it('still goes ahead of reminder and campaign sends', async () => {
      const { channel, fake, advance } = await setup();
      const sent = [
        channel.send(command('campaign', 'c0')),
        channel.send(command('campaign', 'c1')),
      ];
      const found = channel.lookup(lookupRequest());
      await advance(GAP);
      await expect(found).resolves.toEqual(foundFor());
      expect(text(fake)).toEqual(['c0']);
      await advance(HOUR);
      await Promise.all(sent);
      expect(starts(fake)).toEqual([0, 2 * GAP]);
    });
  });

  it('returns a sanitized failed lookup, never the SDK error (invariant 7)', async () => {
    const { channel, fake, advance } = await setup();
    fake.lookupBehaviour = (phone) => Promise.reject(new Error(`no user for ${phone}`));
    const found = channel.lookup(lookupRequest());
    await advance(1);
    const error = await found;
    expect(error).toEqual({
      ...lookupRequest('+84912345678'),
      status: 'failed',
      reason: 'provider_error',
    });
    expect(error).not.toHaveProperty('cause');
    expect(error).not.toHaveProperty('message');
  });

  it('settles a send retryable when the reservation hangs, and keeps the lane running', async () => {
    let hang = true;
    const reserve = vi.fn(() => (hang ? new Promise<void>(() => undefined) : undefined));
    const { channel, fake, advance } = await setup({ quota: { reserve } });
    const first = channel.send(command());
    const found = channel.lookup(lookupRequest());
    await advance(DEFAULT_SEND_LIMITS.sendTimeoutMs);
    await expect(first).resolves.toMatchObject({ error: 'temporary', retryable: true });
    expect(channel.stalled()).toBe(false);
    hang = false;
    await advance(DEFAULT_SEND_LIMITS.sendTimeoutMs);
    expect(await found).toMatchObject({ status: 'failed', reason: 'quota_unavailable' });
    const next = channel.send(command());
    await advance(1);
    await expect(next).resolves.toMatchObject({ status: 'sent' });
    expect(fake.sendStarts).toHaveLength(1);
    expect(fake.lookups).toBe(0);
  });

  it('never calls the provider when the timeout timer throws', async () => {
    const broken = () => {
      throw new Error('bad timer');
    };
    const onStall = vi.fn();
    const reserve = vi.fn();
    const release = vi.fn();
    const { channel, fake, advance, deps } = await setup({ onStall, quota: { reserve, release } });
    const sleep = deps.sleep;
    let armed = 0;
    deps.sleep = (ms, signal) =>
      ms === DEFAULT_SEND_LIMITS.sendTimeoutMs && ++armed === 2 ? broken() : sleep(ms, signal);
    const sent = channel.send(command());
    await advance(1);
    await expect(sent).resolves.toMatchObject({ error: 'temporary', retryable: true });
    expect(fake.sendStarts).toHaveLength(0);
    expect(channel.stalled()).toBe(false);
    expect(onStall).not.toHaveBeenCalled();
    // The reservation went through, so its slot is handed back.
    expect(release).toHaveBeenCalledWith(['sends'], START + DEFAULT_SEND_LIMITS.sendTimeoutMs);
    expect(channel.quota().sends).toEqual([]);
    deps.sleep = sleep;
    const next = channel.send(command());
    await advance(1);
    await expect(next).resolves.toMatchObject({ status: 'sent' });
  });

  // No tick counting (#66): a timer that rejects, however soon, is a timer that fired. The call it
  // was bounding is ambiguous and the lane is stalled for good, so there is never a second call.
  it.each([
    ['at once', () => Promise.reject(new Error('bad timer'))],
    [
      'after many ticks',
      async () => {
        for (let i = 0; i < 10; i++) await null;
        throw new Error('bad timer');
      },
    ],
  ])(
    'treats a call timer that rejects %s as a timeout: unknown, then stalled',
    async (_, broken) => {
      const onStall = vi.fn();
      const { channel, fake, advance, deps } = await setup({ onStall });
      const sleep = deps.sleep;
      deps.sleep = (ms, signal) =>
        ms === DEFAULT_SEND_LIMITS.sendTimeoutMs ? broken() : sleep(ms, signal);
      fake.behaviour = () => new Promise<SendResult>(() => undefined);
      const sent = channel.send(command());
      const queuedBehind = channel.send(command());
      await advance(1);
      await expect(sent).resolves.toMatchObject({ error: 'unknown', retryable: false });
      await expect(queuedBehind).resolves.toMatchObject({
        error: 'not_connected',
        retryable: true,
      });
      expect(channel.stalled()).toBe(true);
      expect(onStall).toHaveBeenCalledTimes(1);
      deps.sleep = sleep;
      const later = channel.send(command());
      await advance(HOUR);
      await expect(later).resolves.toMatchObject({ error: 'not_connected' });
      expect(fake.sendStarts.length).toBeLessThanOrEqual(1);
    },
  );

  it('hands the reservation back when the call is refused after it (closed or disconnected)', async () => {
    let finish!: () => void;
    const reserve = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const release = vi.fn(() => Promise.reject(new Error('redis down')));
    const { channel, fake, advance } = await setup({ quota: { reserve, release } });
    const sent = channel.send(command());
    await advance(1);
    fake.connected = false;
    finish();
    await expect(sent).resolves.toMatchObject({ error: 'not_connected', retryable: true });
    const timeout = DEFAULT_SEND_LIMITS.sendTimeoutMs;
    expect(release).toHaveBeenLastCalledWith(['sends'], START + timeout);
    fake.connected = true;
    const found = channel.lookup(lookupRequest());
    await advance(1);
    channel.close();
    finish();
    expect(await found).toMatchObject({ status: 'not_connected' });
    await advance(1);
    expect(release).toHaveBeenLastCalledWith(['lookups'], START + 1 + timeout);
    expect(release).toHaveBeenCalledTimes(2);
    expect(fake.sendStarts).toHaveLength(0);
    expect(fake.lookups).toBe(0);
  });

  it('does not release a slot that was used', async () => {
    const release = vi.fn();
    const { channel, advance } = await setup({ quota: { reserve: vi.fn(), release } });
    const sent = channel.send(command());
    await advance(1);
    await expect(sent).resolves.toMatchObject({ status: 'sent' });
    expect(release).not.toHaveBeenCalled();
  });

  it('refuses an invalid account scope with a typed error that carries no input', async () => {
    const { channel } = await setup();
    const invalid = { ...account, tenantId: 'not-a-uuid-0912345678' };
    const err: unknown = await channel.start(invalid).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccountScopeError);
    expect(err).toMatchObject({ reason: 'config_invalid' });
    expect(String((err as Error).message)).not.toContain('0912345678');
  });

  it('refuses to rebind start() to another channel kind', async () => {
    const { channel, fake, advance } = await setup();
    await expect(channel.start({ ...account, kind: 'zalo_oa' })).rejects.toThrow(/another account/);
    await expect(channel.start({ ...account, kind: 'zalo_oa' })).rejects.toMatchObject({
      name: 'AccountScopeError',
      reason: 'scope_mismatch',
    });
    const sent = channel.send(command());
    await advance(1);
    await expect(sent).resolves.toMatchObject({ status: 'sent' });
    expect(fake.sendStarts).toHaveLength(1);
  });
});

describe("owner's final fix round 3(a)/5(a) (20/10)", () => {
  const text = (fake: FakeChannel) =>
    fake.sendStarts.map((s) => (s.command.content as { text: string }).text);
  const LONGEST_GAP = DEFAULT_SEND_LIMITS.minGapMs + DEFAULT_SEND_LIMITS.jitterMs - 1;

  describe('staff sends are never refused for queueing, only by a ceiling', () => {
    it('sends a burst of 25 staff lines in order, although it outlasts maxWaitMs', async () => {
      const { channel, fake, advance } = await setup({ random: 0.9999 });
      const sent = Array.from({ length: 25 }, (_, i) => channel.send(command('manual', `m${i}`)));
      await advance(HOUR);
      const results = await Promise.all(sent);
      expect(results.every((r) => r.status === 'sent')).toBe(true);
      expect(text(fake)).toEqual(Array.from({ length: 25 }, (_, i) => `m${i}`));
      expect(starts(fake).at(-1)).toBe(24 * LONGEST_GAP);
      expect(starts(fake).at(-1)).toBeGreaterThan(DEFAULT_SEND_LIMITS.maxWaitMs);
    });

    it('refuses the tail of a burst that hits the hour ceiling, keeping FIFO (sent prefix)', async () => {
      // 14 sends in the hour: 6 slots left, the oldest frees 50 minutes from now.
      const sends = Array.from({ length: 14 }, (_, i) => START - 10 * 60_000 + i);
      const { channel, fake, advance } = await setup({
        quota: { initial: { sends, bulk: [], lookups: [] } },
        limits: { sendsPerHour: 20 },
      });
      const sent = Array.from({ length: 10 }, (_, i) => channel.send(command('manual', `m${i}`)));
      await advance(10 * 60_000);
      const results = await Promise.all(sent);
      expect(results.map((r) => r.status)).toEqual([
        ...Array<string>(6).fill('sent'),
        ...Array<string>(4).fill('failed'),
      ]);
      expect(results[9]).toMatchObject({ error: 'rate_limited', retryable: true });
      expect(text(fake)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5']);
    });

    it('still bounds campaign and lookup waits by maxWaitMs', async () => {
      const { channel, fake, advance } = await setup();
      // More campaign sends than fit, one gap apart, into maxWaitMs.
      const bulk = Array.from({ length: 40 }, (_, i) => channel.send(command('campaign', `c${i}`)));
      const found = channel.lookup(lookupRequest());
      await advance(HOUR);
      const results = await Promise.all(bulk);
      expect(await found).toEqual(foundFor());
      expect(results.at(-1)).toMatchObject({ error: 'rate_limited', retryable: true });
      expect(starts(fake).at(-1)).toBeLessThanOrEqual(DEFAULT_SEND_LIMITS.maxWaitMs);
    });
  });

  describe('the start stamp is the moment of the provider call', () => {
    it('records the call time, not the dequeue time, when the reservation is slow', async () => {
      const time = fakeTime();
      const calls: number[] = [];
      // The reservation takes 20 s of the clock.
      const reserve = vi.fn((_lists: readonly string[], at: number) => {
        calls.push(at);
        time.deps.now = () => START + 20_000;
        time.deps.wall = () => START + 20_000;
      });
      const fake = new FakeChannel(() => time.deps.now());
      const channel = createQueuedChannel(() => fake, time.deps, { quota: { reserve } });
      await channel.start(account);
      const sent = channel.send(command());
      await flush();
      await expect(sent).resolves.toMatchObject({ status: 'sent' });
      expect(fake.sendStarts[0]?.at).toBe(START + 20_000);
      expect(channel.quota().sends).toEqual([START + 20_000]);
      // The persisted stamp (latest possible start) is not before the real start.
      expect(calls[0]).toBeGreaterThanOrEqual(START + 20_000);
    });

    it('refuses (and releases) a call whose reservation outlived sendTimeoutMs', async () => {
      const release = vi.fn();
      const time = fakeTime();
      const reserve = vi.fn(() => {
        time.deps.now = () => START + DEFAULT_SEND_LIMITS.sendTimeoutMs + 1;
      });
      const fake = new FakeChannel(() => START);
      const channel = createQueuedChannel(() => fake, time.deps, { quota: { reserve, release } });
      await channel.start(account);
      const sent = channel.send(command());
      await flush();
      await expect(sent).resolves.toMatchObject({ error: 'temporary', retryable: true });
      expect(release).toHaveBeenCalledTimes(1);
      expect(fake.sendStarts).toHaveLength(0);
      expect(channel.quota().sends).toEqual([]);
    });
  });

  it('keeps the gap after a call whose end could not be read (clock threw)', async () => {
    const { channel, fake, advance, deps } = await setup();
    const now = deps.now;
    fake.behaviour = (c) => {
      deps.now = () => {
        throw new Error('clock broken');
      };
      return Promise.resolve(sentFor(c));
    };
    const first = channel.send(command());
    const waiting = channel.send(command());
    await flush();
    await expect(first).resolves.toMatchObject({ status: 'sent' });
    await expect(waiting).resolves.toMatchObject({ error: 'temporary', retryable: true });
    deps.now = now;
    fake.behaviour = (c) => Promise.resolve(sentFor(c));
    const after = channel.send(command());
    await advance(LONGEST_GAP - 1);
    expect(fake.sendStarts).toHaveLength(1);
    await advance(1);
    await expect(after).resolves.toMatchObject({ status: 'sent' });
    expect(starts(fake)).toEqual([0, LONGEST_GAP]);
  });

  it('reserves every list a call counts in (a bulk send is also a send)', async () => {
    const reserve = vi.fn();
    const { channel, advance } = await setup({ quota: { reserve } });
    const sent = [
      channel.send(command('campaign')),
      channel.send(command('reminder')),
      channel.send(command('manual')),
    ];
    const found = channel.lookup(lookupRequest());
    await advance(HOUR);
    await Promise.all([...sent, found]);
    expect(reserve.mock.calls.map(([lists]) => lists as unknown)).toEqual([
      ['sends', 'bulk'],
      ['sends'],
      ['lookups'],
      ['sends', 'bulk'],
    ]);
  });

  it('never reserves for an item when close() ran during the arm ticks', async () => {
    const reserve = vi.fn();
    const { channel, fake, deps } = await setup({ quota: { reserve } });
    const sleep = deps.sleep;
    deps.sleep = (ms, signal) => {
      if (ms === DEFAULT_SEND_LIMITS.sendTimeoutMs) channel.close();
      return sleep(ms, signal);
    };
    const sent = channel.send(command());
    await flush();
    await expect(sent).resolves.toMatchObject({ error: 'not_connected', retryable: true });
    expect(reserve).not.toHaveBeenCalled();
    expect(fake.sendStarts).toHaveLength(0);
  });

  it('reports a disconnect as not_connected even when the call timer also failed', async () => {
    const { channel, fake, deps } = await setup();
    const sleep = deps.sleep;
    deps.sleep = (ms, signal) => {
      if (ms !== DEFAULT_SEND_LIMITS.sendTimeoutMs) return sleep(ms, signal);
      fake.connected = false;
      return Promise.reject(new Error('bad timer'));
    };
    const sent = channel.send(command());
    await flush();
    await expect(sent).resolves.toMatchObject({ error: 'not_connected', retryable: true });
  });

  it('binds one account even when two start() calls race', async () => {
    const { channel, fake } = await setup({ start: false });
    let finish!: () => void;
    fake.startBehaviour = () => new Promise<void>((r) => (finish = r));
    const first = channel.start(account);
    const other = { ...account, channelAccountId: '0190a6b2-0000-7000-8000-000000000009' };
    await expect(channel.start(other)).rejects.toThrow(/another account/);
    finish();
    await first;
    const otherCommand = { ...command(), channelAccountId: other.channelAccountId };
    await expect(channel.send(otherCommand)).rejects.toThrow(/another account/);
  });

  it.each(['./send-queue.ts', './send-limits.ts'])(
    'runs under Node type stripping: no parameter properties in %s',
    (file) => {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(source).toMatch(/constructor\(/);
      expect(source).not.toMatch(/constructor\([^)]*\b(readonly|private|public|protected)\s/);
    },
  );

  it('reports a start() refused by the windows as rate_limited, uncounted and released', async () => {
    const release = vi.fn();
    // A re-imposed ceiling keeps every counted start in the snapshot (A16 keeps only the newest).
    // A day one: the clock passes an hour below, which an hour ceiling's window would drop.
    const { channel, fake, advance } = await setup({
      quota: { reserve: vi.fn(), release },
      limits: { sendsPerDay: 20 },
    });
    refuseStarts.next = 1;
    const first = command();
    const refused = channel.send(first);
    // Queued behind the refused item: it must not be failed with it.
    const queued = channel.send(command('campaign'));
    await advance(1);
    await expect(refused).resolves.toMatchObject({ error: 'rate_limited', retryable: true });
    expect(release).toHaveBeenCalledTimes(1);
    expect(channel.stalled()).toBe(false);
    // Only that item failed: the queued campaign send still goes out, with no gap owed.
    await expect(queued).resolves.toMatchObject({ status: 'sent' });
    expect(starts(fake)).toEqual([0]);
    const next = channel.send(command());
    await advance(HOUR);
    await expect(next).resolves.toMatchObject({ status: 'sent' });
    expect(fake.sendStarts).toHaveLength(2);
    // The refused start was never counted: one counted start per provider call.
    expect(channel.quota().sends).toEqual(fake.sendStarts.map((s) => s.at));
    expect(fake.sendStarts.map((s) => s.command.externalMessageId)).not.toContain(
      first.externalMessageId,
    );
  });
});

describe('with the shared FakeChannel (@spamkt/shared/testing)', () => {
  it('passes its results through, serially and spaced, and maps its failures unchanged', async () => {
    const time = fakeTime();
    class LookupFake extends SharedFakeChannel {
      getProfile = () => Promise.resolve(null);
      getProfiles = () => Promise.resolve([]);
      sendVerification = (v: VerificationText): Promise<SendResult> =>
        Promise.resolve({
          status: 'sent',
          tenantId: v.tenantId,
          channelAccountId: v.channelAccountId,
          externalMessageId: v.requestId,
          externalEventId: null,
          cliMsgId: null,
          sentAt: new Date(START).toISOString(),
        });
    }
    const shared = new LookupFake({ echo: 'none' });
    const channel = createQueuedChannel(() => shared, time.deps);
    await channel.start(account);
    shared.failNextSend('blocked');
    shared.lookupNext(foundFor());
    const sent = [
      channel.send(command()),
      channel.send(command()),
      channel.lookup(lookupRequest()),
    ];
    await time.advance(HOUR);
    const [blocked, ok, found] = await Promise.all(sent);
    expect(blocked).toMatchObject({ status: 'failed', error: 'blocked', retryable: false });
    expect(ok).toMatchObject({ status: 'sent', externalEventId: 'fake-msg-1' });
    expect(found).toEqual(foundFor());
    expect(shared.sent).toHaveLength(2);
    // A16: no send window, so the snapshot keeps the newest send only.
    expect(channel.quota().sends).toEqual([START + DEFAULT_SEND_LIMITS.minGapMs]);
  });
});

describe('S0-10g2: startup and provider stalls are terminally safe (#66)', () => {
  const other = { ...account, channelAccountId: '0190a6b2-0000-7000-8000-000000000009' };
  const texts = (fake: FakeChannel) =>
    fake.sendStarts.map((s) => (s.command.content as { text: string }).text);

  describe('start()', () => {
    it('shares one inner.start between concurrent start() calls for the same scope', async () => {
      const { channel, fake } = await setup({ start: false });
      let finish!: () => void;
      const inner = vi.fn(() => new Promise<void>((r) => (finish = r)));
      fake.startBehaviour = inner;
      const first = channel.start(account);
      const second = channel.start({ ...account });
      await flush();
      expect(inner).toHaveBeenCalledTimes(1);
      finish();
      await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
      // Already started: a later start() for the same scope does not start the channel again.
      await channel.start(account);
      expect(inner).toHaveBeenCalledTimes(1);
      await expect(channel.start(other)).rejects.toThrow(/another account/);
    });

    it('fails every concurrent caller of a failed start, then lets a retry start again', async () => {
      const { channel, fake, advance } = await setup({ start: false });
      const inner = vi.fn(() => Promise.reject(new Error('login failed')));
      fake.startBehaviour = inner;
      const results = await Promise.allSettled([channel.start(account), channel.start(account)]);
      expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
      expect(inner).toHaveBeenCalledTimes(1);
      await expect(channel.send(command())).resolves.toMatchObject({ error: 'not_connected' });
      fake.startBehaviour = () => Promise.resolve();
      await channel.start(account);
      const sent = channel.send(command());
      await advance(1);
      await expect(sent).resolves.toMatchObject({ status: 'sent' });
    });

    it('refuses a foreign scope while the same-scope start is still in flight', async () => {
      const { channel, fake } = await setup({ start: false });
      let finish!: () => void;
      const inner = vi.fn(() => new Promise<void>((r) => (finish = r)));
      fake.startBehaviour = inner;
      const first = channel.start(account);
      await expect(channel.start(other)).rejects.toThrow(/another account/);
      const otherTenant = { ...account, tenantId: other.channelAccountId };
      await expect(channel.start(otherTenant)).rejects.toThrow(/another account/);
      finish();
      await first;
      expect(inner).toHaveBeenCalledTimes(1);
    });
  });

  describe('close()', () => {
    it('stops the inner channel once, refuses later start() and unbinds the account', async () => {
      const { channel, fake } = await setup();
      const stop = vi.spyOn(fake, 'stop');
      const closing = [channel.close(), channel.close()];
      await expect(Promise.all(closing)).resolves.toEqual([undefined, undefined]);
      expect(stop).toHaveBeenCalledTimes(1);
      await expect(channel.start(account)).rejects.toThrow(/closed/);
      // Unbound: a command for any account is refused (closed), never a send.
      const foreign = { ...command(), channelAccountId: other.channelAccountId };
      await expect(channel.send(foreign)).resolves.toMatchObject({
        error: 'not_connected',
        retryable: true,
      });
      await expect(channel.lookup(lookupRequest())).resolves.toMatchObject({
        status: 'not_connected',
      });
      expect(fake.sendStarts).toHaveLength(0);
    });

    it('swallows a failing inner stop', async () => {
      const { channel, fake } = await setup();
      fake.stop = () => Promise.reject(new Error('socket gone'));
      await expect(channel.close()).resolves.toBeUndefined();
    });

    it('wins over a start() still in flight: that start rejects and binds nothing', async () => {
      const { channel, fake, advance } = await setup({ start: false });
      let finish!: () => void;
      fake.startBehaviour = () => new Promise<void>((r) => (finish = r));
      const starting = channel.start(account);
      await flush();
      const closing = channel.close();
      finish();
      await expect(starting).rejects.toThrow(/closed/);
      await closing;
      const sent = channel.send(command());
      await advance(HOUR);
      await expect(sent).resolves.toMatchObject({ error: 'not_connected' });
      expect(fake.sendStarts).toHaveLength(0);
    });
  });

  describe('a stall is terminal', () => {
    it('ignores a late failure of a timed-out lookup and never calls the provider again', async () => {
      const onStall = vi.fn();
      const { channel, fake, advance } = await setup({ onStall });
      let fail!: () => void;
      fake.lookupBehaviour = () =>
        new Promise<string>((_, reject) => (fail = () => reject(new Error('late'))));
      const found = channel.lookup(lookupRequest());
      const rejected = expect(found).resolves.toMatchObject({
        status: 'failed',
        reason: 'timeout',
      });
      await advance(DEFAULT_SEND_LIMITS.sendTimeoutMs);
      await rejected;
      fail();
      await advance(HOUR);
      expect(channel.stalled()).toBe(true);
      const results = [channel.send(command('manual')), channel.send(command('campaign'))];
      await expect(channel.lookup(lookupRequest())).resolves.toMatchObject({
        status: 'not_connected',
      });
      await advance(HOUR);
      await expect(Promise.all(results)).resolves.toMatchObject([
        { error: 'not_connected', retryable: true },
        { error: 'not_connected', retryable: true },
      ]);
      expect(fake.lookups).toBe(1);
      expect(fake.sendStarts).toHaveLength(0);
      expect(onStall).toHaveBeenCalledTimes(1);
    });

    it('keeps a timed-out send unknown (never retryable) even when it later succeeds', async () => {
      const { channel, fake, advance } = await setup();
      let finish!: () => void;
      fake.behaviour = (c) => new Promise((resolve) => (finish = () => resolve(sentFor(c))));
      const sent = channel.send(command());
      await advance(DEFAULT_SEND_LIMITS.sendTimeoutMs);
      finish();
      await advance(1);
      await expect(sent).resolves.toMatchObject({ error: 'unknown', retryable: false });
      expect(channel.quota().sends).toHaveLength(1);
    });
  });

  it('wakes for a staff send even when the injected sleep ignores its abort signal', async () => {
    // The lookup hour is full (30 restored); its oldest frees 50 s from now.
    const lookups = Array.from({ length: 30 }, (_, i) => START - HOUR + 50_000 + i);
    const { channel, fake, deps, advance } = await setup({
      quota: { initial: { sends: [], bulk: [], lookups } },
    });
    // Window sleeps only end on time: the wake must not depend on the sleep honouring the signal.
    const sleep = deps.sleep;
    deps.sleep = (ms, signal) =>
      ms === DEFAULT_SEND_LIMITS.sendTimeoutMs ? sleep(ms, signal) : sleep(ms);
    // One queued lookup makes the pump sleep those 50 s on a sleep a wake cannot cut short.
    const late = channel.lookup(lookupRequest());
    await advance(1);
    expect(fake.lookups).toBe(0);
    const staff = channel.send(command('manual', 'staff'));
    await advance(1);
    await expect(staff).resolves.toMatchObject({ status: 'sent' });
    expect(texts(fake)).toEqual(['staff']);
    expect(fake.lookups).toBe(0);
    await advance(60_000);
    await expect(late).resolves.toEqual(foundFor());
    expect(fake.lookups).toBe(1);
  });

  it('keeps the lane going after a refused start, with no gap owed', async () => {
    const release = vi.fn();
    const { channel, fake, advance } = await setup({ quota: { reserve: vi.fn(), release } });
    refuseStarts.next = 1;
    const first = command();
    const refused = channel.send(first);
    await advance(1);
    await expect(refused).resolves.toMatchObject({ error: 'rate_limited', retryable: true });
    expect(release).toHaveBeenCalledTimes(1);
    expect(fake.sendStarts).toHaveLength(0);
    expect(channel.quota().sends).toEqual([]);
    expect(channel.stalled()).toBe(false);
    // The lane keeps going, with no gap owed: the refused start never reached the provider.
    const next = channel.send(command());
    await advance(1);
    await expect(next).resolves.toMatchObject({ status: 'sent' });
    expect(starts(fake)).toEqual([1]);
    expect(fake.sendStarts[0]?.command.externalMessageId).not.toBe(first.externalMessageId);
  });

  it('expires a long lane prefix and keeps FIFO for the rest', async () => {
    const { channel, fake, advance } = await setup();
    const early = Array.from({ length: 2_000 }, (_, i) =>
      channel.send(command('campaign', `a${i}`)),
    );
    await advance(5 * 60_000);
    const results = await Promise.all(early);
    const sent = fake.sendStarts.length;
    expect(sent).toBeGreaterThan(0);
    expect(results.filter((r) => r.status === 'sent')).toHaveLength(sent);
    expect(results.filter((r) => r.status === 'failed' && r.error === 'rate_limited')).toHaveLength(
      2_000 - sent,
    );
    expect(texts(fake)).toEqual(Array.from({ length: sent }, (_, i) => `a${i}`));
  });
});

describe('lookup deadline (S11-01b)', () => {
  it('drops a lookup still queued at notAfter without a quota slot or provider call', async () => {
    const { channel, fake, advance, deps } = await setup();
    const first = channel.send(command());
    await advance(1);
    const late = channel.lookup(lookupRequest(), deps.wall() + 1);
    const inTime = channel.lookup(lookupRequest(), deps.wall() + 60_000);
    await advance(GAP);
    await expect(first).resolves.toMatchObject({ status: 'sent' });
    await expect(late).resolves.toMatchObject({ status: 'failed', reason: 'timeout' });
    await advance(GAP);
    await expect(inTime).resolves.toMatchObject({ status: 'found' });
    expect(fake.lookups).toBe(1);
    expect(channel.quota().lookups).toHaveLength(1);
  });
});

describe('profile lookups (S15-09): getUserInfo on its own lane and window', () => {
  const rejection = async (p: Promise<unknown>) => {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(LookupRejectedError);
    return err as LookupRejectedError;
  };

  it('passes getProfile(uid) through and answers its profile, never a send', async () => {
    const { channel, fake, advance } = await setup();
    const found = channel.profile('u1');
    await advance(1);
    await expect(found).resolves.toEqual({
      phone: '+84912345678',
      globalId: 'G-u1',
      avatarUrl: null,
      displayName: null,
    });
    expect(fake.profileArgs).toEqual(['u1']);
    expect(fake.sendStarts).toHaveLength(0);
    expect(fake.lookups).toBe(0);
    expect(channel.quota().profiles).toEqual([START]);
    expect(channel.quota().lookups).toEqual([]);
  });

  it('runs a queued staff send before a profile lookup', async () => {
    const { channel, fake, advance } = await setup();
    // A first send takes the lane, so both the profile and the reply queue behind its gap.
    const first = channel.send(command());
    await advance(1);
    const profile = channel.profile('u1');
    const reply = channel.send(command('manual', 'reply'));
    await advance(GAP);
    await expect(reply).resolves.toMatchObject({ status: 'sent' });
    expect(fake.profileArgs).toEqual([]);
    await advance(GAP);
    await expect(profile).resolves.toMatchObject({ globalId: 'G-u1' });
    await first;
    expect(starts(fake)).toEqual([0, GAP]);
  });

  it('ranks below lookups and above reminders', async () => {
    const { channel, fake, advance } = await setup();
    const order: string[] = [];
    fake.profileBehaviour = (uid) => {
      order.push(`profile:${uid}`);
      return Promise.resolve(null);
    };
    fake.lookupBehaviour = (phone) => {
      order.push(`lookup:${phone}`);
      return Promise.resolve('x');
    };
    const sendOf = fake.behaviour;
    fake.behaviour = (c) => {
      order.push(`send:${c.priority}`);
      return sendOf(c);
    };
    const first = channel.send(command());
    await advance(1);
    const rest = [
      channel.send(command('reminder')),
      channel.profile('u1'),
      channel.lookup(lookupRequest()),
    ];
    await advance(4 * GAP);
    await Promise.all([first, ...rest]);
    expect(order).toEqual(['send:manual', 'lookup:+84912345678', 'profile:u1', 'send:reminder']);
  });

  it('refuses a profile that could only run after the core stopped waiting', async () => {
    const { channel, fake, advance } = await setup();
    const first = channel.profile('u0');
    await advance(GAP);
    await first;
    await advance(600_000 - 30_000); // 30 s before the next slot: under maxWaitMs, over the wait
    const refused = rejection(channel.profile('u1'));
    await advance(30_000);
    expect((await refused).code).toBe('rate_limited');
    expect(fake.profileArgs).toEqual(['u0']);
  });

  it('allows one call per 10 minutes and refuses one in between without calling the SDK', async () => {
    const { channel, fake, advance } = await setup();
    const first = channel.profile('u0');
    await advance(GAP);
    await first;
    const refused = rejection(channel.profile('u1'));
    await advance(GAP);
    expect((await refused).code).toBe('rate_limited');
    await advance(600_000);
    const later = channel.profile('u2');
    await advance(GAP);
    await later;
    expect(fake.profileArgs).toEqual(['u0', 'u2']);
  });

  it('keeps its window apart from lookups: a full profile hour still lets a lookup run', async () => {
    // Full hour; its oldest expires in 120 s, past maxWaitMs: a new profile is refused at once.
    const profiles = Array.from({ length: 20 }, (_, i) => START - HOUR + 120_000 + i);
    const { channel, fake, advance } = await setup({
      quota: { initial: { sends: [], bulk: [], lookups: [], profiles } },
    });
    const refused = rejection(channel.profile('u1'));
    const found = channel.lookup(lookupRequest());
    await advance(GAP);
    await expect(found).resolves.toEqual(foundFor());
    expect((await refused).code).toBe('rate_limited');
    expect(fake.profileArgs).toEqual([]);
  });

  it('restores a snapshot from before S15-09 (no profiles list) with an empty profile window', async () => {
    const { channel, fake, advance } = await setup({
      quota: { initial: { sends: [START - 1_000], bulk: [], lookups: [] } },
    });
    const found = channel.profile('u0');
    await advance(GAP);
    await found;
    expect(fake.profileArgs).toEqual(['u0']);
  });

  it('only tightens: 50 an hour stays 20, 5 an hour is 5', async () => {
    expect(() =>
      createQueuedChannel(() => new FakeChannel(() => START), fakeTime().deps, {
        limits: { profilesPerHour: 50 },
      }),
    ).toThrow(RangeError);
    const { channel, fake, advance } = await setup({ limits: { profilesPerHour: 5 } });
    const settled: PromiseSettledResult<unknown>[] = [];
    for (let n = 0; n < 6; n++) {
      const all = Promise.allSettled([channel.profile(`u${n}`)]);
      await advance(600_000);
      settled.push(...(await all));
    }
    expect(fake.profileArgs).toHaveLength(5);
    expect(settled[5]?.status).toBe('rejected');
  });

  it('turns an SDK error into failed, never its text (it may quote the phone)', async () => {
    const { channel, fake, advance } = await setup();
    fake.profileBehaviour = () => Promise.reject(new Error('user 0912345678 not found'));
    const found = rejection(channel.profile('u1'));
    await advance(1);
    const err = await found;
    expect(err.code).toBe('failed');
    expect(err.message).not.toContain('0912345678');
    expect(JSON.stringify(err)).not.toContain('0912345678');
    expect(err.cause).toBeUndefined();
  });

  it('refuses without a call when the session is down', async () => {
    const reserve = vi.fn();
    const { channel, fake, advance } = await setup({ quota: { reserve } });
    fake.connected = false;
    const found = rejection(channel.profile('u1'));
    await advance(1);
    expect((await found).code).toBe('not_connected');
    expect(fake.profileArgs).toEqual([]);
    expect(reserve).not.toHaveBeenCalled();
    expect(channel.quota().profiles).toEqual([]);
  });

  it('times out a hung profile at 10 seconds without stalling later profiles or staff sends', async () => {
    const onStall = vi.fn();
    const { channel, fake, advance } = await setup({ onStall });
    fake.profileBehaviour = () => new Promise(() => undefined);
    const timedOut = rejection(channel.profile('hung'));
    await advance(9_999);
    expect(channel.stalled()).toBe(false);
    await advance(1);
    expect((await timedOut).code).toBe('timeout');
    expect(channel.stalled()).toBe(false);
    expect(onStall).not.toHaveBeenCalled();
    fake.profileBehaviour = () => Promise.resolve(null);
    await advance(600_000);
    const next = channel.profile('next');
    const reply = channel.send(command());
    await advance(3 * GAP);
    await expect(reply).resolves.toMatchObject({ status: 'sent' });
    await expect(next).resolves.toBeNull();
    expect(fake.profileArgs).toEqual(['hung', 'next']);
  });

  it('leaves no asynchronous gap between the final connection check, counting and getProfile', async () => {
    const { channel, fake, advance } = await setup();
    const status = fake.status.bind(fake);
    let checks = 0;
    fake.status = () => {
      if (++checks === 2) queueMicrotask(() => (fake.connected = false));
      return status();
    };
    fake.profileBehaviour = () => {
      if (!fake.connected) throw new Error('not_connected');
      return Promise.resolve(null);
    };
    const found = channel.profile('u1');
    const observed = Promise.allSettled([found]);
    await advance(1);
    expect(await observed).toEqual([{ status: 'fulfilled', value: null }]);
    expect(channel.quota().profiles).toHaveLength(1); // a provider call really started
  });

  it('reserves the profiles list before the call', async () => {
    const reserve = vi.fn();
    const { channel, advance } = await setup({ quota: { reserve } });
    const found = channel.profile('u1');
    await advance(1);
    await found;
    expect(reserve).toHaveBeenCalledWith(['profiles'], START + DEFAULT_SEND_LIMITS.sendTimeoutMs);
  });
});

describe('portal verification codes (S11-04b): the verification lane', () => {
  const verification = (over: Partial<VerificationSend> = {}): VerificationSend => ({
    tenantId,
    channelAccountId,
    requestId: randomUUID(),
    uid: '987654321',
    code: '123456',
    ...over,
  });
  const NOT_SENT = { status: 'failed', retryable: false, error: 'invalid_command' };

  it('goes after manual sends and before lookups, profiles and reminders', async () => {
    const { channel, fake, advance } = await setup();
    const first = channel.send(command('manual', 'in flight'));
    const all = [
      channel.send(command('reminder', 'reminder')),
      channel.profile('u1'),
      channel.lookup(lookupRequest()),
      channel.sendVerification(verification()),
      channel.send(command('manual', 'manual')),
    ];
    await advance(HOUR);
    await Promise.all([first, ...all]);
    expect(fake.trace).toEqual(['send', 'send', 'verify', 'lookup', 'profile', 'send']);
    expect(fake.sendStarts.map((s) => (s.command.content as { text: string }).text)).toEqual([
      'in flight',
      'manual',
      'reminder',
    ]);
  });

  it('waits behind every queued manual send', async () => {
    const { channel, fake, advance } = await setup();
    const sent = [channel.send(command('manual', 'm0')), channel.send(command('manual', 'm1'))];
    sent.push(channel.send(command('manual', 'm2')));
    const code = channel.sendVerification(verification());
    await advance(HOUR);
    await Promise.all(sent);
    await expect(code).resolves.toMatchObject({ status: 'sent' });
    expect(fake.trace).toEqual(['send', 'send', 'send', 'verify']);
  });

  it('starts at least one gap after a manual start, and a lookup yields to it', async () => {
    const { channel, fake, advance } = await setup();
    const manual = channel.send(command('manual', 'first'));
    const found = channel.lookup(lookupRequest());
    const code = channel.sendVerification(verification());
    await advance(GAP - 1);
    expect(fake.verifications).toHaveLength(0);
    expect(fake.lookups).toBe(0);
    await advance(1);
    await expect(code).resolves.toMatchObject({ status: 'sent' });
    expect(fake.verifications[0]!.at - fake.sendStarts[0]!.at).toBeGreaterThanOrEqual(GAP);
    expect(fake.verifications[0]!.at - START).toBe(GAP);
    expect(fake.lookups).toBe(0); // the lookup did not take the verification's gap
    await advance(HOUR);
    await Promise.all([manual, found]);
    expect(fake.trace).toEqual(['send', 'verify', 'lookup']);
  });

  it('sends the fixed template to the uid and answers keyed by the request id', async () => {
    const { channel, fake, advance } = await setup();
    const v = verification({ code: '654321', uid: '555000111' });
    const pending = channel.sendVerification(v);
    await advance(1);
    await expect(pending).resolves.toMatchObject({
      status: 'sent',
      tenantId,
      channelAccountId,
      externalMessageId: v.requestId,
    });
    expect(fake.verifications).toHaveLength(1);
    expect(fake.verifications[0]!.v).toEqual({
      tenantId,
      channelAccountId,
      requestId: v.requestId,
      uid: '555000111',
      text: renderPortalCodeMessage('654321'),
    });
    expect(fake.sendStarts).toHaveLength(0);
  });

  it('fails rate_limited (retryable, no provider call) when queued past maxWaitMs', async () => {
    const { channel, fake, advance } = await setup();
    const n = DEFAULT_SEND_LIMITS.maxWaitMs / GAP + 10;
    const manual = Array.from({ length: n }, () => channel.send(command('manual')));
    const code = channel.sendVerification(verification());
    await advance(HOUR);
    await Promise.all(manual);
    await expect(code).resolves.toMatchObject({
      status: 'failed',
      error: 'rate_limited',
      retryable: true,
    });
    expect(fake.verifications).toHaveLength(0);
  });

  it('fails not_connected (retryable) on a disconnected session, without a provider call', async () => {
    const { channel, fake, advance } = await setup();
    fake.connected = false;
    const code = channel.sendVerification(verification());
    await advance(1);
    await expect(code).resolves.toMatchObject({
      status: 'failed',
      error: 'not_connected',
      retryable: true,
    });
    expect(fake.verifications).toHaveLength(0);
  });

  it('fails not_connected before the account is bound', async () => {
    const { channel, fake } = await setup({ start: false });
    await expect(channel.sendVerification(verification())).resolves.toMatchObject({
      status: 'failed',
      error: 'not_connected',
      retryable: true,
    });
    expect(fake.verifications).toHaveLength(0);
  });

  it('fails temporary (retryable) when the quota reservation is rejected', async () => {
    const reserve = vi.fn(() => Promise.reject(new Error('redis down')));
    const { channel, fake, advance } = await setup({ quota: { reserve } });
    const code = channel.sendVerification(verification());
    await advance(1);
    await expect(code).resolves.toMatchObject({
      status: 'failed',
      error: 'temporary',
      retryable: true,
    });
    expect(fake.verifications).toHaveLength(0);
  });

  it('answers unknown (never retried) when the provider throws', async () => {
    const { channel, fake, advance } = await setup();
    fake.verifyBehaviour = () => Promise.reject(new Error('SECRET-MARK'));
    const v = verification();
    const code = channel.sendVerification(v);
    await advance(1);
    const result = await code;
    expect(result).toMatchObject({
      status: 'failed',
      error: 'unknown',
      retryable: false,
      externalMessageId: v.requestId,
    });
    expect(JSON.stringify(result)).not.toContain('SECRET-MARK');
  });

  it('answers unknown when the provider answers about another code id', async () => {
    const { channel, fake, advance } = await setup();
    fake.verifyBehaviour = (v) =>
      Promise.resolve({
        status: 'sent',
        tenantId: v.tenantId,
        channelAccountId: v.channelAccountId,
        externalMessageId: randomUUID(),
        externalEventId: null,
        cliMsgId: null,
        sentAt: new Date(START).toISOString(),
      });
    const code = channel.sendVerification(verification());
    await advance(1);
    await expect(code).resolves.toMatchObject({
      status: 'failed',
      error: 'unknown',
      retryable: false,
    });
  });

  it.each<{ name: string; over: Partial<VerificationSend> }>([
    { name: 'an empty uid', over: { uid: '' } },
    { name: 'a 5-digit code', over: { code: '12345' } },
    { name: 'a 7-digit code', over: { code: '1234567' } },
    { name: 'a code with a letter', over: { code: '12345a' } },
    { name: 'a request id that is not a uuid', over: { requestId: 'not-a-uuid' } },
    { name: 'another account', over: { channelAccountId: '0190a6b2-0000-7000-8000-0000000000ff' } },
    { name: 'another tenant', over: { tenantId: '0190a6b2-0000-7000-8000-0000000000ee' } },
  ])('refuses $name as invalid_command, provider uncalled', async ({ over }) => {
    const { channel, fake, advance } = await setup();
    const result = await channel.sendVerification(verification(over));
    await advance(HOUR);
    expect(result).toMatchObject(NOT_SENT);
    expect(fake.verifications).toHaveLength(0);
    expect(fake.trace).toEqual([]);
  });
});
