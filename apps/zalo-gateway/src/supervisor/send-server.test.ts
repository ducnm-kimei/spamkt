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
  zaloVerifyBinding,
  zaloVerifyClaimKey,
  zaloVerifyCommandKey,
  zaloVerifyReplyKey,
} from '@spamkt/shared';
import { eventually } from '@spamkt/shared/testing/eventually';
import { connectRedis } from '../stream.js';
import { createGatewayLogger } from '../logger.js';
import { SendCommandServer, type VerifyDelivery } from './send-server.js';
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

  it('replies and logs the numeric code of a failed send, nothing else of the result', async () => {
    const a = account();
    const s = await setup([a]);
    const command = a.command();
    s.supervisor.send.mockResolvedValueOnce({
      status: 'failed',
      tenantId: a.tenantId,
      channelAccountId: a.channelAccountId,
      externalMessageId: command.externalMessageId,
      error: 'unknown',
      retryable: false,
      sdkCode: 216,
    });
    await push(a.channelAccountId, envelope(command));
    await eventually(() => expect(s.logged()).toHaveLength(1));
    const stored = await redis.get(
      zaloSendReplyKey(a.channelAccountId, command.externalMessageId, 0),
    );
    expect(sendResultSchema.parse(JSON.parse(stored!))).toMatchObject({
      error: 'unknown',
      sdkCode: 216,
    });
    expect(s.logged()[0]).toMatchObject({ code: 'SEND_COMMAND_ACCEPTED', sdkCode: 216 });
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

  it('neither sends nor replies when its claim SET failed after reaching Redis', async () => {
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
    const { channelAccountId: id } = a;
    expect(await redis.exists(zaloSendReplyKey(id, command.externalMessageId, 0))).toBe(0);
    expect(s.lines.join('')).not.toContain(TEXT);
    expect(s.lines.join('')).not.toContain(THREAD);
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

describe('SendCommandServer: portal verification codes (S11-04b)', () => {
  const CODE = '123456';
  const UID = '555000111';
  // The fake DEK: the "sealed" bytes are the JSON payload itself, so a test can craft any plaintext.
  const sealedOf = (payload: unknown) => Buffer.from(JSON.stringify(payload)).toString('base64');

  function verifyAccount() {
    const a = account();
    keys.add(zaloVerifyCommandKey(a.channelAccountId));
    const request = (over: Record<string, unknown> = {}) => {
      const requestId = randomUUID();
      keys.add(zaloVerifyClaimKey(a.channelAccountId, requestId));
      keys.add(zaloVerifyReplyKey(a.channelAccountId, requestId));
      return {
        version: 1,
        requestId,
        tenantId: a.tenantId,
        channelAccountId: a.channelAccountId,
        notAfter: Date.now() + 60_000,
        sealed: sealedOf({ code: CODE, uid: UID }),
        ...over,
      };
    };
    return { ...a, request };
  }
  const pushVerify = (channelAccountId: string, value: unknown) =>
    redis.lpush(zaloVerifyCommandKey(channelAccountId), JSON.stringify(value));

  async function setupVerify(accounts: ReturnType<typeof verifyAccount>[], withVerify = true) {
    const lines: string[] = [];
    const order: string[] = [];
    const listing = new Map<string, Listed>(
      accounts.map((a) => [a.channelAccountId, { tenantId: a.tenantId, desiredState: 'running' }]),
    );
    const verify = {
      open: vi.fn(async (_tenantId: string, _binding: string, sealed: Buffer) =>
        Buffer.from(sealed),
      ),
      send: vi.fn(async (v: Parameters<VerifyDelivery['send']>[0]): Promise<SendResult> => {
        order.push('verify');
        return {
          status: 'sent',
          tenantId: v.tenantId,
          channelAccountId: v.channelAccountId,
          externalMessageId: v.requestId,
          externalEventId: '1001',
          cliMsgId: null,
          sentAt: new Date().toISOString(),
        };
      }),
    } satisfies VerifyDelivery;
    const supervisor = {
      send: vi.fn(async (c: SendCommand) => {
        order.push('send');
        return sent(c);
      }),
      listed: vi.fn((id: string) => listing.get(id)),
    };
    const log = createGatewayLogger('trace', { write: (line: string) => void lines.push(line) });
    const server = new SendCommandServer(redis, supervisor, log, {
      blockSeconds: 1,
      drainMs: 300,
      ...(withVerify ? { verify } : {}),
    });
    servers.push(server);
    server.setAccounts(accounts.map((a) => a.channelAccountId));
    await server.start();
    const logged = () =>
      lines
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((l) => l.msg === 'send.command');
    return { server, supervisor, verify, listing, lines, logged, order };
  }

  it('claims, opens the seal, sends once and stores a reply keyed by the code id', async () => {
    const a = verifyAccount();
    const s = await setupVerify([a]);
    const request = a.request();
    await pushVerify(a.channelAccountId, request);
    await eventually(() => expect(s.logged()).toHaveLength(1));
    expect(s.verify.open).toHaveBeenCalledExactlyOnceWith(
      a.tenantId,
      zaloVerifyBinding(request.requestId),
      expect.any(Buffer),
    );
    expect(s.verify.send).toHaveBeenCalledExactlyOnceWith({
      tenantId: a.tenantId,
      channelAccountId: a.channelAccountId,
      requestId: request.requestId,
      uid: UID,
      code: CODE,
    });
    expect(s.supervisor.send).not.toHaveBeenCalled();
    const claim = zaloVerifyClaimKey(a.channelAccountId, request.requestId);
    expect(await redis.get(claim)).toBe('gateway');
    expect(await redis.ttl(claim)).toBeGreaterThan(0);
    const reply = zaloVerifyReplyKey(a.channelAccountId, request.requestId);
    expect(await redis.type(reply)).toBe('string');
    const stored = await redis.get(reply);
    expect(sendResultSchema.parse(JSON.parse(stored!))).toMatchObject({
      status: 'sent',
      externalMessageId: request.requestId,
    });
    expect(await redis.ttl(reply)).toBeGreaterThan(0);
    // No stored value or reply holds the code or the uid; the logs carry ids and a code only.
    for (const value of [await redis.get(claim), stored]) {
      expect(value).not.toContain(CODE);
      expect(value).not.toContain(UID);
    }
    expect(s.logged()[0]).toMatchObject({
      code: 'VERIFY_COMMAND_ACCEPTED',
      tenantId: a.tenantId,
      channelAccountId: a.channelAccountId,
    });
    const text = s.lines.join('');
    expect(text).not.toContain(CODE);
    expect(text).not.toContain(UID);
    expect(text).not.toContain(request.sealed);
  });

  it('replies and logs the numeric code of a failed code send', async () => {
    const a = verifyAccount();
    const s = await setupVerify([a]);
    const request = a.request();
    s.verify.send.mockResolvedValueOnce({
      status: 'failed',
      tenantId: a.tenantId,
      channelAccountId: a.channelAccountId,
      externalMessageId: request.requestId,
      error: 'unknown',
      retryable: false,
      sdkCode: 216,
    });
    await pushVerify(a.channelAccountId, request);
    await eventually(() => expect(s.logged()).toHaveLength(1));
    const stored = await redis.get(zaloVerifyReplyKey(a.channelAccountId, request.requestId));
    expect(sendResultSchema.parse(JSON.parse(stored!))).toMatchObject({ sdkCode: 216 });
    expect(s.logged()[0]).toMatchObject({ code: 'VERIFY_COMMAND_ACCEPTED', sdkCode: 216 });
    expect(s.lines.join('')).not.toContain(CODE);
    expect(s.lines.join('')).not.toContain(UID);
  });

  it('answers invalid_command without sending when the seal does not open', async () => {
    const a = verifyAccount();
    const s = await setupVerify([a]);
    s.verify.open.mockRejectedValueOnce(new Error(`SEALED_OPEN_FAILED ${CODE}`));
    const request = a.request();
    await pushVerify(a.channelAccountId, request);
    await eventually(() => expect(s.logged()).toHaveLength(2));
    expect(s.logged().map((l) => l.code)).toEqual([
      'VERIFY_SEAL_INVALID',
      'VERIFY_COMMAND_ACCEPTED',
    ]);
    expect(s.verify.send).not.toHaveBeenCalled();
    const stored = await redis.get(zaloVerifyReplyKey(a.channelAccountId, request.requestId));
    expect(sendResultSchema.parse(JSON.parse(stored!))).toMatchObject({
      status: 'failed',
      error: 'invalid_command',
      retryable: false,
      tenantId: a.tenantId,
      channelAccountId: a.channelAccountId,
      externalMessageId: request.requestId,
    });
    expect(s.lines.join('')).not.toContain(CODE);
  });

  it.each([
    { name: 'a short code', payload: { code: '12345', uid: UID } },
    { name: 'a missing uid', payload: { code: CODE } },
    { name: 'an extra key', payload: { code: CODE, uid: UID, text: 'x' } },
    { name: 'a payload that is not an object', payload: 'nope' },
  ])('answers invalid_command without sending for $name', async ({ payload }) => {
    const a = verifyAccount();
    const s = await setupVerify([a]);
    const request = a.request({ sealed: sealedOf(payload) });
    await pushVerify(a.channelAccountId, request);
    await eventually(() => expect(s.logged()).toHaveLength(2));
    expect(s.logged()[0]).toMatchObject({ code: 'VERIFY_SEAL_INVALID' });
    expect(s.verify.send).not.toHaveBeenCalled();
    const stored = await redis.get(zaloVerifyReplyKey(a.channelAccountId, request.requestId));
    expect(JSON.parse(stored!)).toMatchObject({ status: 'failed', error: 'invalid_command' });
  });

  it.each([
    { name: 'past its notAfter', code: 'VERIFY_COMMAND_EXPIRED' },
    { name: 'for another tenant than the listed one', code: 'VERIFY_COMMAND_FOREIGN' },
    { name: 'under the key of another account', code: 'VERIFY_COMMAND_FOREIGN' },
    { name: 'for an account whose desired state is stopped', code: 'VERIFY_COMMAND_FOREIGN' },
    { name: 'whose claim the core already holds', code: 'VERIFY_COMMAND_FENCED' },
    { name: 'that is not JSON', code: 'VERIFY_COMMAND_INVALID' },
    { name: 'with an unknown field', code: 'VERIFY_COMMAND_INVALID' },
  ])('never opens or sends a command $name', async ({ name, code }) => {
    const a = verifyAccount();
    const s = await setupVerify([a]);
    let request: Record<string, unknown> | string = a.request();
    if (name.startsWith('past')) request = a.request({ notAfter: Date.now() - 1 });
    if (name.startsWith('for another tenant')) request = a.request({ tenantId: randomUUID() });
    if (name.startsWith('under the key')) request = a.request({ channelAccountId: randomUUID() });
    if (name.startsWith('for an account'))
      s.listing.set(a.channelAccountId, { tenantId: a.tenantId, desiredState: 'stopped' });
    if (name.startsWith('whose claim'))
      await redis.set(
        zaloVerifyClaimKey(a.channelAccountId, request.requestId as string),
        ZALO_SEND_CLAIM_CORE,
      );
    if (name.startsWith('that is not')) request = '{not json';
    if (name.startsWith('with an unknown')) request = { ...a.request(), extra: true };
    await redis.lpush(
      zaloVerifyCommandKey(a.channelAccountId),
      typeof request === 'string' ? request : JSON.stringify(request),
    );
    await eventually(() => expect(s.logged()).toHaveLength(1));
    expect(s.logged()[0]).toMatchObject({ code });
    expect(s.verify.open).not.toHaveBeenCalled();
    expect(s.verify.send).not.toHaveBeenCalled();
    if (typeof request !== 'string')
      expect(
        await redis.get(zaloVerifyReplyKey(a.channelAccountId, request.requestId as string)),
      ).toBeNull();
    expect(s.lines.join('')).not.toContain(CODE);
  });

  it('sends the same envelope once, however often it is pushed', async () => {
    const a = verifyAccount();
    const s = await setupVerify([a]);
    const request = a.request();
    await pushVerify(a.channelAccountId, request);
    await pushVerify(a.channelAccountId, request);
    await eventually(() => expect(s.logged()).toHaveLength(2));
    expect(
      s
        .logged()
        .map((l) => l.code)
        .sort(),
    ).toEqual(['VERIFY_COMMAND_ACCEPTED', 'VERIFY_COMMAND_FENCED']);
    expect(s.verify.send).toHaveBeenCalledOnce();
  });

  it('leaves the verification list untouched without a verify option', async () => {
    const a = verifyAccount();
    const s = await setupVerify([a], false);
    await pushVerify(a.channelAccountId, a.request());
    await pause(1_500);
    expect(await redis.llen(zaloVerifyCommandKey(a.channelAccountId))).toBe(1);
    expect(s.logged()).toEqual([]);
    expect(s.supervisor.send).not.toHaveBeenCalled();
  });

  it('blocks on every verification list before any staff send list (BRPOP serves the first)', async () => {
    const a = verifyAccount();
    const b = verifyAccount();
    const s = await setupVerify([a, b]);
    const spy = vi.spyOn(s.server.client, 'brpop');
    const expected = [
      zaloVerifyCommandKey(a.channelAccountId),
      zaloVerifyCommandKey(b.channelAccountId),
      zaloSendCommandKey(a.channelAccountId),
      zaloSendCommandKey(b.channelAccountId),
      1,
    ];
    await eventually(() =>
      expect((spy.mock.calls as unknown[][]).map((c) => JSON.stringify(c))).toContain(
        JSON.stringify(expected),
      ),
    );
  });

  it('without a verify option blocks on the staff send lists only', async () => {
    const a = verifyAccount();
    const s = await setupVerify([a], false);
    const spy = vi.spyOn(s.server.client, 'brpop');
    await eventually(() =>
      expect((spy.mock.calls as unknown[][]).map((c) => JSON.stringify(c))).toContain(
        JSON.stringify([zaloSendCommandKey(a.channelAccountId), 1]),
      ),
    );
  });
});
