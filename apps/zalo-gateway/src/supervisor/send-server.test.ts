// The core send command path, gateway end (S2-14b): real Valkey from Compose, a fake supervisor (no
// child, no zca-js). Random account and tenant UUIDs isolate runs; every key created is deleted.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type SendCommand,
  type SendResult,
  sendResultSchema,
  ZALO_SEND_CLAIM_CORE,
  ZALO_SEND_MAX_ATTEMPT,
  ZALO_SEND_RESULT_WAIT_MS,
  zaloSendClaimKey,
  zaloSendCommandKey,
  zaloSendReplyKey,
} from '@spamkt/shared';
import { eventually } from '@spamkt/shared/testing/eventually';
import { connectRedis } from '../stream.js';
import { createGatewayLogger } from '../logger.js';
import { SendCommandServer } from './send-server.js';
import { MAX_SEND_ATTEMPT, SEND_RESULT_MS } from './supervisor.js';

const {
  REDIS_HOST = 'redis',
  REDIS_PORT = '6379',
  REDIS_DB = '0',
  REDIS_PASSWORD = '',
} = process.env;
const auth = REDIS_PASSWORD ? `:${encodeURIComponent(REDIS_PASSWORD)}@` : '';
const TEXT = 'nội dung bí mật của khách';
const THREAD = '7788990011223344556';
let redis: Redis;
const keys = new Set<string>();
const servers: SendCommandServer[] = [];
beforeAll(async () => {
  redis = await connectRedis(`redis://${auth}${REDIS_HOST}:${REDIS_PORT}/${REDIS_DB}`);
});
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  if (keys.size) await redis.del(...keys);
  keys.clear();
});
afterAll(() => redis?.disconnect());

type Listed = { tenantId: string; desiredState: 'running' | 'stopped' } | undefined;
const sent = (c: SendCommand): SendResult => ({
  status: 'sent',
  tenantId: c.tenantId,
  channelAccountId: c.channelAccountId,
  externalMessageId: c.externalMessageId,
  externalEventId: '1001',
  cliMsgId: '2002',
  sentAt: new Date().toISOString(),
});

function account() {
  const tenantId = randomUUID(),
    channelAccountId = randomUUID();
  keys.add(zaloSendCommandKey(channelAccountId));
  const command = (attempt = 0, over: Partial<SendCommand> = {}): SendCommand => {
    const c: SendCommand = {
      tenantId,
      channelAccountId,
      externalMessageId: randomUUID(),
      origin: 'staff',
      priority: 'manual',
      threadType: 'user',
      threadId: THREAD,
      content: { type: 'text', text: TEXT },
      quoteMsgId: null,
      ...over,
    };
    keys.add(zaloSendClaimKey(channelAccountId, c.externalMessageId, attempt));
    keys.add(zaloSendReplyKey(channelAccountId, c.externalMessageId, attempt));
    return c;
  };
  return { tenantId, channelAccountId, command };
}

async function setup(accounts: ReturnType<typeof account>[], blockSeconds = 1) {
  const lines: string[] = [];
  const listing = new Map<string, Listed>(
    accounts.map((a) => [a.channelAccountId, { tenantId: a.tenantId, desiredState: 'running' }]),
  );
  const supervisor = {
    send: vi.fn(async (c: SendCommand) => sent(c)),
    listed: vi.fn((id: string) => listing.get(id)),
  };
  const log = createGatewayLogger('trace', { write: (line: string) => void lines.push(line) });
  const server = new SendCommandServer(redis, supervisor, log, { blockSeconds, drainMs: 300 });
  servers.push(server);
  server.setAccounts(accounts.map((a) => a.channelAccountId));
  await server.start();
  const logged = () =>
    lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.msg === 'send.command');
  return { server, supervisor, listing, lines, logged };
}
// LPUSH like the core (FIFO with the server's BRPOP).
const push = (channelAccountId: string, value: unknown) =>
  redis.lpush(
    zaloSendCommandKey(channelAccountId),
    typeof value === 'string' ? value : JSON.stringify(value),
  );
const envelope = (command: SendCommand, attempt = 0, notAfter = Date.now() + 60_000) => ({
  version: 1,
  attempt,
  notAfter,
  command,
});
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('SendCommandServer', () => {
  it('claims, sends once and stores one reply with bounded TTLs; logs codes only', async () => {
    const a = account();
    const s = await setup([a]);
    const command = a.command(2);
    await push(a.channelAccountId, envelope(command, 2));
    await eventually(() => expect(s.logged()).toHaveLength(1));
    expect(s.supervisor.send).toHaveBeenCalledExactlyOnceWith(command, 2);
    const claim = zaloSendClaimKey(a.channelAccountId, command.externalMessageId, 2);
    expect(await redis.get(claim)).toBe('gateway');
    const claimTtl = await redis.ttl(claim);
    expect(claimTtl).toBeGreaterThan(0);
    expect(claimTtl).toBeLessThanOrEqual(172_800);
    const reply = zaloSendReplyKey(a.channelAccountId, command.externalMessageId, 2);
    expect(await redis.type(reply)).toBe('string'); // a box read without consuming it
    const stored = await redis.get(reply);
    expect(sendResultSchema.parse(JSON.parse(stored!))).toMatchObject({
      status: 'sent',
      externalMessageId: command.externalMessageId,
    });
    const replyTtl = await redis.ttl(reply);
    expect(replyTtl).toBeGreaterThan(0);
    expect(replyTtl).toBeLessThanOrEqual(3_600);
    expect(s.logged()[0]).toMatchObject({
      code: 'SEND_COMMAND_ACCEPTED',
      tenantId: a.tenantId,
      channelAccountId: a.channelAccountId,
      attempt: 2,
    });
    expect(s.lines.join('')).not.toContain(TEXT);
    expect(s.lines.join('')).not.toContain(THREAD);
  });

  it.each<[string, string]>([
    ['another tenant', 'SEND_COMMAND_FOREIGN'],
    ['not listed', 'SEND_COMMAND_FOREIGN'],
    ['stopped', 'SEND_COMMAND_FOREIGN'],
    ['key of another account', 'SEND_COMMAND_FOREIGN'],
    ['invalid JSON', 'SEND_COMMAND_INVALID'],
    ['extra key', 'SEND_COMMAND_INVALID'],
  ])('drops a command (%s) without sending: %s', async (kind, code) => {
    const a = account(),
      other = account();
    const s = await setup([a]);
    const command = a.command();
    if (kind === 'another tenant')
      await push(a.channelAccountId, envelope({ ...command, tenantId: randomUUID() }));
    else if (kind === 'not listed') {
      s.listing.delete(a.channelAccountId);
      await push(a.channelAccountId, envelope(command));
    } else if (kind === 'stopped') {
      s.listing.set(a.channelAccountId, { tenantId: a.tenantId, desiredState: 'stopped' });
      await push(a.channelAccountId, envelope(command));
    } else if (kind === 'key of another account')
      await push(a.channelAccountId, envelope(other.command()));
    else if (kind === 'invalid JSON') await push(a.channelAccountId, `{"text":"${TEXT}"`);
    else await push(a.channelAccountId, { ...envelope(command), extra: true });
    await eventually(() => expect(s.logged()).toHaveLength(1));
    expect(s.logged()[0]).toMatchObject({ code });
    expect(s.supervisor.send).not.toHaveBeenCalled();
    expect(s.lines.join('')).not.toContain(TEXT);
    expect(s.lines.join('')).not.toContain(THREAD);
  });

  it('never sends an attempt the core has fenced, nor the same envelope twice', async () => {
    const a = account();
    const s = await setup([a]);
    const fenced = a.command();
    await redis.set(
      zaloSendClaimKey(a.channelAccountId, fenced.externalMessageId, 0),
      ZALO_SEND_CLAIM_CORE,
      'EX',
      60,
    );
    await push(a.channelAccountId, envelope(fenced));
    await eventually(() => expect(s.logged()).toHaveLength(1));
    expect(s.logged()[0]).toMatchObject({ code: 'SEND_COMMAND_FENCED' });
    expect(s.supervisor.send).not.toHaveBeenCalled();
    const twice = a.command();
    await push(a.channelAccountId, envelope(twice));
    await push(a.channelAccountId, envelope(twice));
    await eventually(() => expect(s.logged()).toHaveLength(3));
    expect(s.supervisor.send).toHaveBeenCalledExactlyOnceWith(twice, 0);
    expect(s.logged().map((l) => l.code)).toContain('SEND_COMMAND_FENCED');
  });

  it('serves accounts added through setAccounts and stops serving removed ones', async () => {
    const a = account();
    const s = await setup([]);
    s.listing.set(a.channelAccountId, { tenantId: a.tenantId, desiredState: 'running' });
    const first = a.command();
    await push(a.channelAccountId, envelope(first));
    await pause(1_500);
    expect(s.supervisor.send).not.toHaveBeenCalled();
    s.server.setAccounts([a.channelAccountId.toUpperCase(), 'not-a-uuid']);
    await eventually(() => expect(s.supervisor.send).toHaveBeenCalledOnce());
    s.server.setAccounts([]);
    await pause(1_500); // the round still blocking on the old keys ends first
    await push(a.channelAccountId, envelope(a.command()));
    await pause(1_500);
    expect(s.supervisor.send).toHaveBeenCalledOnce();
    expect(await redis.llen(zaloSendCommandKey(a.channelAccountId))).toBe(1);
  });

  it('drops an envelope past notAfter without claiming or sending it', async () => {
    const a = account();
    const s = await setup([a]);
    const late = a.command();
    await push(a.channelAccountId, envelope(late, 0, Date.now() - 1));
    await eventually(() => expect(s.logged()).toHaveLength(1));
    expect(s.logged()[0]).toMatchObject({ code: 'SEND_COMMAND_EXPIRED', attempt: 0 });
    expect(s.supervisor.send).not.toHaveBeenCalled();
    expect(
      await redis.exists(zaloSendClaimKey(a.channelAccountId, late.externalMessageId, 0)),
    ).toBe(0);
  });

  it('answers not_connected when its own claim SET failed after reaching Redis', async () => {
    const a = account();
    const s = await setup([a]);
    const realSet = redis.set.bind(redis) as (...args: unknown[]) => Promise<unknown>;
    const set = vi.spyOn(redis, 'set').mockImplementationOnce((async (...args: unknown[]) => {
      await realSet(...args); // stored, but the client saw an error (e.g. a timeout)
      throw new Error('Command timed out');
    }) as never);
    const command = a.command();
    await push(a.channelAccountId, envelope(command));
    await eventually(() => expect(s.logged()).toHaveLength(1));
    set.mockRestore();
    expect(s.logged()[0]).toMatchObject({ code: 'SEND_CLAIM_FAILED' });
    expect(s.supervisor.send).not.toHaveBeenCalled();
    const reply = await redis.get(
      zaloSendReplyKey(a.channelAccountId, command.externalMessageId, 0),
    );
    expect(sendResultSchema.parse(JSON.parse(reply!))).toMatchObject({
      status: 'failed',
      error: 'not_connected',
      retryable: true,
      externalMessageId: command.externalMessageId,
    });
  });

  it('stores no reply when the claim SET never reached Redis', async () => {
    const a = account();
    const s = await setup([a]);
    const set = vi
      .spyOn(redis, 'set')
      .mockImplementationOnce((async () =>
        Promise.reject(new Error('Connection is closed.'))) as never);
    const command = a.command();
    await push(a.channelAccountId, envelope(command));
    await eventually(() => expect(s.logged()).toHaveLength(1));
    set.mockRestore();
    expect(s.logged()[0]).toMatchObject({ code: 'SEND_CLAIM_FAILED' });
    expect(s.supervisor.send).not.toHaveBeenCalled();
    const { channelAccountId: id } = a;
    expect(await redis.exists(zaloSendReplyKey(id, command.externalMessageId, 0))).toBe(0);
    expect(await redis.exists(zaloSendClaimKey(id, command.externalMessageId, 0))).toBe(0);
  });

  it('an idle server wakes as soon as setAccounts adds an account', async () => {
    const a = account();
    const s = await setup([], 5);
    s.listing.set(a.channelAccountId, { tenantId: a.tenantId, desiredState: 'running' });
    await pause(100); // idle, waiting up to 5 s
    await push(a.channelAccountId, envelope(a.command()));
    const started = Date.now();
    s.server.setAccounts([a.channelAccountId]);
    await eventually(() => expect(s.supervisor.send).toHaveBeenCalledOnce());
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('a slow send of one account does not delay another account', async () => {
    const a = account(),
      b = account();
    const s = await setup([a, b]);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    s.supervisor.send.mockImplementation(async (c: SendCommand) => {
      if (c.channelAccountId === a.channelAccountId) await held;
      return sent(c);
    });
    const slow = a.command(),
      fast = b.command();
    await push(a.channelAccountId, envelope(slow));
    await eventually(() => expect(s.supervisor.send).toHaveBeenCalledOnce());
    await push(b.channelAccountId, envelope(fast));
    const replyB = zaloSendReplyKey(b.channelAccountId, fast.externalMessageId, 0);
    await eventually(async () => expect(await redis.exists(replyB)).toBe(1));
    const replyA = zaloSendReplyKey(a.channelAccountId, slow.externalMessageId, 0);
    expect(await redis.exists(replyA)).toBe(0);
    release();
    await eventually(async () => expect(await redis.exists(replyA)).toBe(1));
  });

  it('close() resolves promptly while BRPOP blocks and while a send is in flight', async () => {
    const a = account();
    const blocked = await setup([a], 5);
    await pause(200);
    let started = Date.now();
    await blocked.server.close();
    expect(Date.now() - started).toBeLessThan(2_000);
    await blocked.server.close(); // idempotent
    const busy = await setup([a], 5);
    busy.supervisor.send.mockImplementation(() => new Promise<SendResult>(() => undefined));
    await push(a.channelAccountId, envelope(a.command()));
    await eventually(() => expect(busy.supervisor.send).toHaveBeenCalledOnce());
    started = Date.now();
    await busy.server.close();
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

it('waits longer than the supervisor and never asks it for an attempt it refuses', () => {
  expect(ZALO_SEND_RESULT_WAIT_MS).toBeGreaterThan(SEND_RESULT_MS + 20_000);
  expect(ZALO_SEND_MAX_ATTEMPT).toBeLessThanOrEqual(MAX_SEND_ATTEMPT);
});

it('backs off BRPOP failures and logs only when it starts failing and when it recovers', async () => {
  const lines: string[] = [];
  const calls: number[] = [];
  const blocking = Object.assign(new EventEmitter(), {
    options: {},
    connect: vi.fn(async () => undefined),
    brpop: vi.fn(async () => {
      calls.push(Date.now());
      if (calls.length <= 2) throw new Error('Connection is closed.');
      await pause(50);
      return null;
    }),
    disconnect: vi.fn(),
  });
  const fake = { duplicate: vi.fn(() => blocking) } as unknown as Redis;
  const supervisor = { send: vi.fn(), listed: vi.fn() };
  const log = createGatewayLogger('trace', { write: (line: string) => void lines.push(line) });
  const server = new SendCommandServer(fake, supervisor, log, { blockSeconds: 1 });
  server.setAccounts([randomUUID()]);
  await server.start();
  try {
    await eventually(() => expect(calls.length).toBeGreaterThanOrEqual(4));
    expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(900); // 1 s
    expect(calls[2]! - calls[1]!).toBeGreaterThanOrEqual(1_900); // then 2 s
    const codes = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.msg === 'send.command')
      .map((l) => l.code);
    expect(codes).toEqual(['SEND_COMMAND_FAILED', 'SEND_COMMAND_RESUMED']);
  } finally {
    await server.close();
  }
});
