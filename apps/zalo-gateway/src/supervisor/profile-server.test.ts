import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Redis } from 'ioredis';
import {
  type ZaloProfileReply,
  type ZaloProfileRequest,
  type SendCommand,
  ZALO_PROFILE_REPLY_TTL_S,
  zaloProfileCommandKey,
  zaloProfileReplyKey,
  zaloProfileRequestSchema,
} from '@spamkt/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGatewayLogger } from '../logger.js';
import { MAX_PENDING_REQUESTS, type SupervisorMessage } from '../session/ipc.js';
import { Supervisor } from './supervisor.js';
import {
  ProfileServer,
  PROFILE_MAX_INFLIGHT,
  PROFILE_MAX_INFLIGHT_PER_ACCOUNT,
} from './profile-server.js';

const UID = 'PRIVATE-UID';
const FOUND = {
  status: 'found',
  phone: '+84912345678',
  globalId: 'PRIVATE-GLOBAL',
  avatarUrl: 'https://s120-ava-talk.zadn.vn/private-avatar.jpg',
  displayName: 'Chị Hoa',
} as const;
const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
  vi.restoreAllMocks();
});

async function setup(accountCount = 1) {
  const tenantId = randomUUID(),
    channelAccountId = randomUUID();
  const accounts = [
    channelAccountId,
    ...Array.from({ length: accountCount - 1 }, () => randomUUID()),
  ];
  const lines: string[] = [];
  const queue: [string, string][] = [];
  let wake: (() => void) | undefined;
  const blocking = Object.assign(new EventEmitter(), {
    options: { commandTimeout: 500 },
    connect: vi.fn(async () => undefined),
    brpop: vi.fn(async (...args: (string | number)[]) => {
      for (;;) {
        const index = queue.findIndex(([key]) => args.includes(key));
        if (index >= 0) return queue.splice(index, 1)[0]!;
        await new Promise<void>((resolve, reject) => {
          const closed = () => reject(new Error(UID + FOUND.phone + FOUND.globalId));
          wake = () => {
            blocking.off('closed', closed);
            resolve();
          };
          blocking.once('closed', closed);
        });
      }
    }),
    disconnect: vi.fn(() => {
      blocking.emit('closed');
    }),
  });
  // In-memory request/reply transport, as requested for this phase; no DB or external service.
  const replies = new Map<string, { value: ZaloProfileReply; ttl: number }>();
  const redis = {
    duplicate: vi.fn(() => blocking),
    set: vi.fn(async (key: string, value: string, mode: string, ttl: number) => {
      expect(mode).toBe('EX');
      replies.set(key, { value: JSON.parse(value) as ZaloProfileReply, ttl });
      return 'OK';
    }),
  };
  const listing = new Map<string, { tenantId: string; desiredState: 'running' | 'stopped' }>(
    accounts.map((id) => [id, { tenantId, desiredState: 'running' }]),
  );
  const supervisor = {
    listed: (id: string) => listing.get(id),
    profile: vi.fn<(id: string, uid: string | string[]) => Promise<ZaloProfileReply>>(
      async () => FOUND,
    ),
  };
  const server = new ProfileServer(
    redis as unknown as Redis,
    supervisor,
    createGatewayLogger('trace', { write: (line: string) => void lines.push(line) }),
    { drainMs: 10 },
  );
  cleanups.push(async () => {
    await server.close();
    const text = lines.join('');
    for (const secret of [
      UID,
      '+84',
      FOUND.globalId,
      FOUND.avatarUrl,
      'private-avatar',
      FOUND.displayName,
    ])
      expect(text).not.toContain(secret);
    for (const line of lines) {
      const { code, channelAccountId: account, ...base } = JSON.parse(line);
      expect(code).toMatch(/^PROFILE_/);
      if (account !== undefined) expect(account).toMatch(/^[0-9a-f-]{36}$/);
      expect(base).not.toHaveProperty('tenantId');
      expect(base).not.toHaveProperty('requestId');
    }
  });
  server.setAccounts([...accounts.map((id) => id.toUpperCase()), 'bad']);
  await server.start();
  const request = (over: Partial<ZaloProfileRequest> = {}): ZaloProfileRequest => ({
    version: 1,
    requestId: randomUUID(),
    tenantId,
    channelAccountId,
    uid: UID,
    notAfter: Date.now() + 60_000,
    ...over,
  });
  const push = async (value: unknown, account: string = channelAccountId) => {
    queue.push([
      zaloProfileCommandKey(account),
      typeof value === 'string' ? value : JSON.stringify(value),
    ]);
    wake?.();
    await flush();
  };
  const reply = (r: ZaloProfileRequest) =>
    replies.get(zaloProfileReplyKey(r.channelAccountId, r.requestId));
  return {
    server,
    supervisor,
    listing,
    lines,
    redis,
    blocking,
    queue,
    request,
    push,
    reply,
    replies,
    accounts,
  };
}

describe('ProfileServer', () => {
  it('stores a found reply on the account/request key with EX 120', async () => {
    const s = await setup(),
      request = s.request();
    await s.push(zaloProfileRequestSchema.parse(request));
    expect(s.reply(request)).toEqual({ value: FOUND, ttl: ZALO_PROFILE_REPLY_TTL_S });
    expect(s.reply(request)?.value).toMatchObject({ avatarUrl: FOUND.avatarUrl }); // S26-01
    expect(ZALO_PROFILE_REPLY_TTL_S).toBe(120);
    expect(s.supervisor.profile).toHaveBeenCalledExactlyOnceWith(request.channelAccountId, UID);
    expect(s.redis.duplicate).toHaveBeenCalledWith({ lazyConnect: true });
    expect(s.blocking.options.commandTimeout).toBeGreaterThan(2_000);
  });

  it.each([FOUND, { status: 'missing' } as const])(
    'caches $status for ten minutes',
    async (value) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      const s = await setup();
      s.supervisor.profile.mockResolvedValue(value);
      const first = s.request();
      await s.push(first);
      clock.mockReturnValue(now + 599_999);
      const cached = s.request();
      await s.push(cached);
      expect(s.reply(cached)?.value).toEqual(value);
      expect(s.supervisor.profile).toHaveBeenCalledOnce();
      clock.mockReturnValue(now + 600_000);
      const expired = s.request();
      await s.push(expired);
      expect(s.reply(expired)?.value).toEqual(value);
      expect(s.supervisor.profile).toHaveBeenCalledTimes(2);
    },
  );

  it('joins two concurrent requests for the same account and uid, then replies to both', async () => {
    const s = await setup(),
      first = s.request(),
      second = s.request();
    const held = Promise.withResolvers<ZaloProfileReply>();
    s.supervisor.profile.mockReturnValue(held.promise);
    await s.push(first);
    await s.push(second);
    expect(s.supervisor.profile).toHaveBeenCalledOnce();
    expect(s.replies.size).toBe(0);
    held.resolve(FOUND);
    await flush();
    expect(s.reply(first)?.value).toEqual(FOUND);
    expect(s.reply(second)?.value).toEqual(FOUND);
  });

  it('bounds a 50-uid burst across accounts, keeping excess commands in Redis', async () => {
    const s = await setup(5);
    const activeByAccount = new Map<string, number>();
    const release: (() => void)[] = [];
    let active = 0,
      peak = 0,
      accountPeak = 0;
    s.supervisor.profile.mockImplementation((account) => {
      activeByAccount.set(account, (activeByAccount.get(account) ?? 0) + 1);
      peak = Math.max(peak, ++active);
      accountPeak = Math.max(accountPeak, activeByAccount.get(account)!);
      return new Promise<ZaloProfileReply>((resolve) => {
        release.push(() => {
          active--;
          activeByAccount.set(account, activeByAccount.get(account)! - 1);
          resolve(FOUND);
        });
      });
    });
    const requests = Array.from({ length: 50 }, (_, i) =>
      s.request({ channelAccountId: s.accounts[i % s.accounts.length]!, uid: `${UID}-${i}` }),
    );
    await Promise.all(requests.map((r) => s.push(r, r.channelAccountId)));
    expect(active).toBe(PROFILE_MAX_INFLIGHT);
    expect(s.queue).toHaveLength(50 - PROFILE_MAX_INFLIGHT);
    expect(s.replies.size).toBe(0);
    for (let wave = 0; wave < requests.length && s.replies.size < requests.length; wave++) {
      const batch = release.splice(0);
      expect(batch.length).toBeGreaterThan(0);
      for (const done of batch) done();
      await flush();
    }
    expect(peak).toBeLessThanOrEqual(PROFILE_MAX_INFLIGHT);
    expect(accountPeak).toBeLessThanOrEqual(PROFILE_MAX_INFLIGHT_PER_ACCOUNT);
    expect(s.queue).toHaveLength(0);
    for (const request of requests) expect(s.reply(request)?.value).toEqual(FOUND);
  });

  it('keeps IPC capacity for sends during a 50-uid burst on one real supervisor slot', async () => {
    const s = await setup();
    const { tenantId, channelAccountId } = s.request();
    const posted: SupervisorMessage[] = [];
    const child = Object.assign(new EventEmitter(), {
      connected: true,
      pid: 4242,
      send: (message: SupervisorMessage, callback: (error: Error | null) => void) => {
        posted.push(message);
        callback(null);
        return true;
      },
      kill: () => true,
    });
    const supervisor = new Supervisor({
      accounts: [{ tenantId, channelAccountId, kind: 'zalo_personal' }],
      fork: () => child,
      credentials: { load: async () => null, save: async () => undefined },
      quota: {
        load: async () => ({ ok: true, snapshot: null, terminal: null }),
        reserve: async () => ({ outcome: 'recorded', overCeiling: false }),
        markTerminal: async () => undefined,
      },
      log: createGatewayLogger('silent'),
    });
    cleanups.push(async () => {
      const stop = supervisor.stop();
      child.connected = false;
      child.emit('disconnect');
      child.emit('exit', 0);
      await stop;
    });
    supervisor.start();
    await flush();
    const command = (): SendCommand => ({
      tenantId,
      channelAccountId,
      externalMessageId: randomUUID(),
      origin: 'staff',
      priority: 'manual',
      threadType: 'user',
      threadId: 'customer',
      content: { type: 'text', text: 'reply' },
      quoteMsgId: null,
    });
    // Leave exactly the bounded profile allowance and one send slot free.
    const sends = MAX_PENDING_REQUESTS - PROFILE_MAX_INFLIGHT_PER_ACCOUNT - 1;
    for (let i = 0; i < sends; i++) void supervisor.send(command());
    s.supervisor.profile.mockImplementation(
      (id, uid) => supervisor.profile(id, uid) as Promise<ZaloProfileReply>,
    );
    await Promise.all(
      Array.from({ length: 50 }, (_, i) => s.push(s.request({ uid: `${UID}-${i}` }))),
    );
    expect(posted.filter((m) => m.type === 'profile_request')).toHaveLength(
      PROFILE_MAX_INFLIGHT_PER_ACCOUNT,
    );
    expect(s.queue).toHaveLength(50 - PROFILE_MAX_INFLIGHT_PER_ACCOUNT);
    const manual = command();
    const sent = supervisor.send(manual);
    expect(posted.filter((m) => m.type === 'send')).toHaveLength(sends + 1);
    child.emit('message', {
      type: 'send_result',
      tenantId,
      channelAccountId,
      requestId: manual.externalMessageId,
      result: {
        status: 'sent',
        tenantId,
        channelAccountId,
        externalMessageId: manual.externalMessageId,
        externalEventId: 'm1',
        cliMsgId: null,
        sentAt: new Date().toISOString(),
      },
    });
    await expect(sent).resolves.toMatchObject({ status: 'sent' });
    await s.server.close(); // also wakes a loop paused at the per-account limit
  });

  it('never caches errors or a rejected lookup', async () => {
    const s = await setup();
    s.supervisor.profile
      .mockResolvedValueOnce({ status: 'error', code: 'rate_limited' })
      .mockRejectedValueOnce(new Error(UID + FOUND.phone + FOUND.globalId));
    const requests = [s.request(), s.request(), s.request()];
    for (const request of requests) await s.push(request);
    expect(s.reply(requests[0]!)?.value).toEqual({ status: 'error', code: 'rate_limited' });
    expect(s.reply(requests[1]!)?.value).toEqual({ status: 'error', code: 'failed' });
    expect(s.reply(requests[2]!)?.value).toEqual(FOUND);
    expect(s.supervisor.profile).toHaveBeenCalledTimes(3);
  });

  it.each(['expired', 'tenant', 'account', 'unlisted', 'stopped', 'json', 'version', 'extra'])(
    'drops %s without a lookup or reply, with a code-only log',
    async (kind) => {
      const s = await setup(),
        request = s.request();
      let raw: unknown = request;
      if (kind === 'expired') request.notAfter = Date.now() - 1;
      if (kind === 'tenant') request.tenantId = randomUUID();
      if (kind === 'account') request.channelAccountId = randomUUID();
      if (kind === 'unlisted') s.listing.clear();
      if (kind === 'stopped')
        s.listing.set(request.channelAccountId, {
          tenantId: request.tenantId,
          desiredState: 'stopped',
        });
      if (kind === 'json') raw = `{"uid":"${UID}","phone":"${FOUND.phone}"`;
      if (kind === 'version') raw = { ...request, version: undefined };
      if (kind === 'extra') raw = { ...request, globalId: FOUND.globalId };
      await s.push(raw, s.request().channelAccountId);
      expect(s.supervisor.profile).not.toHaveBeenCalled();
      expect(s.replies.size).toBe(0);
      const code = ['json', 'version', 'extra'].includes(kind)
        ? 'INVALID'
        : kind === 'expired'
          ? 'EXPIRED'
          : 'FOREIGN';
      expect(s.lines.map((line) => JSON.parse(line).code)).toContain(`PROFILE_COMMAND_${code}`);
    },
  );

  it('only BRPOPs accounts in setAccounts and rechecks scope even for a cached reply', async () => {
    const s = await setup(),
      request = s.request(),
      other = randomUUID();
    await s.push(request, other);
    expect(s.blocking.brpop).toHaveBeenCalledWith(
      zaloProfileCommandKey(request.channelAccountId),
      2,
    );
    expect(s.blocking.brpop.mock.calls.flat()).not.toContain(zaloProfileCommandKey(other));
    expect(s.supervisor.profile).not.toHaveBeenCalled();
    await s.push(request);
    s.listing.clear();
    await s.push(s.request());
    expect(s.supervisor.profile).toHaveBeenCalledOnce();
    expect(s.replies.size).toBe(1);
  });

  it('does not share cached profiles between accounts', async () => {
    const s = await setup();
    const first = s.request(),
      other = s.request({ channelAccountId: randomUUID() });
    s.listing.set(other.channelAccountId, { tenantId: other.tenantId, desiredState: 'running' });
    s.server.setAccounts([first.channelAccountId, other.channelAccountId]);
    s.supervisor.profile.mockResolvedValueOnce(FOUND).mockResolvedValueOnce({ status: 'missing' });
    await s.push(first);
    await s.push(other, other.channelAccountId);
    expect(s.reply(first)?.value).toEqual(FOUND);
    expect(s.reply(other)?.value).toEqual({ status: 'missing' });
    expect(s.supervisor.profile).toHaveBeenCalledTimes(2);
  });

  it('evicts the oldest of 5,000 cached entries', async () => {
    const s = await setup();
    const first = s.request({ uid: `${UID}-0` });
    await s.push(first);
    for (let i = 1; i <= 5_000; i++) await s.push(s.request({ uid: `${UID}-${i}` }));
    expect(s.supervisor.profile).toHaveBeenCalledTimes(5_001);
    await s.push(s.request({ uid: `${UID}-1` }));
    expect(s.supervisor.profile).toHaveBeenCalledTimes(5_001);
    await s.push(s.request({ uid: first.uid }));
    expect(s.supervisor.profile).toHaveBeenCalledTimes(5_002);
  });

  it('clears cached entries when an account is removed and closes a blocked socket promptly', async () => {
    const s = await setup();
    await s.push(s.request());
    s.server.setAccounts([]);
    s.server.setAccounts([s.request().channelAccountId]);
    await s.push(s.request());
    expect(s.supervisor.profile).toHaveBeenCalledTimes(2);
    await s.server.close();
    await s.server.close();
    expect(s.blocking.disconnect).toHaveBeenCalledOnce();
  });

  it('backs off failed BRPOPs and closes during backoff without logging the error text', async () => {
    const s = await setup();
    s.blocking.brpop.mockRejectedValueOnce(new Error(UID + FOUND.phone));
    await s.push(s.request()); // wake the existing BRPOP; the next round fails
    expect(s.lines.map((line) => JSON.parse(line).code)).toContain('PROFILE_COMMAND_FAILED');
    const count = s.blocking.brpop.mock.calls.length;
    await flush();
    expect(s.blocking.brpop.mock.calls.length).toBe(count);
    await s.server.close();
  });
});
