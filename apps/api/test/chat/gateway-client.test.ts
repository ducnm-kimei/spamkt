// The core end of the send command path (S2-14b) on the Compose Valkey. The "gateway" here is a fake
// written in the test (BRPOP, claim, reply, or deliberately not): no gateway, no Zalo (invariant 10).
// Random account UUIDs isolate runs; every key created is deleted afterwards (no KEYS, no FLUSH).
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  type SendCommand,
  type SendResult,
  ZALO_SEND_CLAIM_CORE,
  ZALO_SEND_CLAIM_GATEWAY,
  ZALO_SEND_COMMAND_TTL_S,
  zaloSendClaimKey,
  zaloSendCommandKey,
  zaloSendReplyKey,
  zaloSendRequestSchema,
} from '@spamkt/shared';
import {
  GATEWAY_REDIS_OPTIONS,
  sendThroughGateway,
} from '../../src/modules/chat/send/gateway-client.js';

const connection = {
  host: process.env.REDIS_HOST ?? 'redis',
  port: Number(process.env.REDIS_PORT ?? 6379),
  db: Number(process.env.REDIS_DB ?? 0),
  ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
};
const quiet = (redis: Redis) => {
  redis.on('error', () => {
    /* Awaited commands report failures. */
  });
  return redis;
};
const redis = quiet(new Redis(connection)); // the test's own commands and the fake gateway's SETs
const core = quiet(new Redis(connection)); // the caller's connection: only duplicated, never used
const gateway = quiet(new Redis(connection)); // the fake gateway's blocking connection
const keys = new Set<string>();
afterEach(async () => {
  if (keys.size) await redis.del(...keys);
  keys.clear();
});
afterAll(() => {
  for (const client of [redis, core, gateway]) client.disconnect();
});

const TIMING = { acceptMs: 200, resultMs: 600 };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function commandOf(attempt = 0): SendCommand {
  const command: SendCommand = {
    tenantId: uuidv7(),
    channelAccountId: uuidv7(),
    externalMessageId: uuidv7(),
    origin: 'staff',
    priority: 'manual',
    threadType: 'user',
    threadId: '7788990011223344556',
    content: { type: 'text', text: 'Hẹn chị 15h nhé' },
    quoteMsgId: null,
  };
  keys.add(zaloSendCommandKey(command.channelAccountId));
  keys.add(zaloSendClaimKey(command.channelAccountId, command.externalMessageId, attempt));
  keys.add(zaloSendReplyKey(command.channelAccountId, command.externalMessageId, attempt));
  return command;
}
const sent = (c: SendCommand, over: Partial<SendResult> = {}): SendResult =>
  ({
    status: 'sent',
    tenantId: c.tenantId,
    channelAccountId: c.channelAccountId,
    externalMessageId: c.externalMessageId,
    externalEventId: '1001',
    cliMsgId: '2002',
    sentAt: '2026-11-05T03:00:00.000Z',
    ...over,
  }) as SendResult;

/** Pops one envelope and claims it; replies with `reply` when given. */
async function fakeGateway(
  command: SendCommand,
  attempt: number,
  o: { reply?: (c: SendCommand) => SendResult } = {},
) {
  const popped = await gateway.brpop(zaloSendCommandKey(command.channelAccountId), 2);
  if (!popped) throw new Error('no command pushed');
  const envelope = zaloSendRequestSchema.parse(JSON.parse(popped[1]));
  const claimKey = zaloSendClaimKey(command.channelAccountId, command.externalMessageId, attempt);
  const won = await redis.set(claimKey, ZALO_SEND_CLAIM_GATEWAY, 'EX', 60, 'NX');
  if (won === 'OK' && o.reply) {
    const replyKey = zaloSendReplyKey(command.channelAccountId, command.externalMessageId, attempt);
    await redis.set(replyKey, JSON.stringify(o.reply(envelope.command)), 'EX', 60);
  }
  return { envelope, raw: JSON.parse(popped[1]) as unknown };
}

describe('sendThroughGateway', () => {
  it('pushes exactly { version, attempt, notAfter, command } and returns the matching reply', async () => {
    const command = commandOf(3);
    const before = Date.now();
    const [outcome, popped] = await Promise.all([
      sendThroughGateway(core, command, 3, TIMING),
      fakeGateway(command, 3, { reply: (c) => sent(c) }),
    ]);
    const expected = { version: 1, attempt: 3, notAfter: expect.any(Number), command };
    expect(popped.raw).toEqual(expected);
    expect(popped.envelope).toEqual(expected);
    expect(popped.envelope.notAfter).toBeGreaterThanOrEqual(before + TIMING.acceptMs);
    expect(popped.envelope.notAfter).toBeLessThanOrEqual(Date.now() + TIMING.acceptMs);
    expect(outcome).toMatchObject({
      kind: 'result',
      result: { status: 'sent', externalMessageId: command.externalMessageId, cliMsgId: '2002' },
    });
  });

  it('fences with core and answers not_accepted when nobody takes the command', async () => {
    const command = commandOf();
    const cmdKey = zaloSendCommandKey(command.channelAccountId);
    await redis.lpush(cmdKey, 'older'); // a command queued before ours
    const started = Date.now();
    const call = sendThroughGateway(core, command, 0, TIMING);
    await pause(100);
    // LPUSH + BRPOP is FIFO: the older entry sits at the tail, BRPOP takes it first.
    expect(await redis.lindex(cmdKey, -1)).toBe('older');
    expect(zaloSendRequestSchema.parse(JSON.parse((await redis.lindex(cmdKey, 0))!))).toMatchObject(
      {
        command: { externalMessageId: command.externalMessageId },
      },
    );
    const ttl = await redis.ttl(cmdKey); // the list expires: a command nobody serves does not stay
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(ZALO_SEND_COMMAND_TTL_S);
    expect(await call).toEqual({ kind: 'not_accepted' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    const claimKey = zaloSendClaimKey(command.channelAccountId, command.externalMessageId, 0);
    expect(await redis.get(claimKey)).toBe(ZALO_SEND_CLAIM_CORE);
    expect(await redis.ttl(claimKey)).toBeGreaterThan(0);
    expect(await redis.lrange(cmdKey, 0, -1)).toEqual(['older']); // ours removed once fenced
  });

  it('answers not_accepted at once when it loses the fence to a core claim', async () => {
    const command = commandOf();
    const claimKey = zaloSendClaimKey(command.channelAccountId, command.externalMessageId, 0);
    const started = Date.now();
    const call = sendThroughGateway(core, command, 0, TIMING);
    await pause(50);
    await redis.set(claimKey, ZALO_SEND_CLAIM_CORE, 'EX', 60); // a concurrent run fenced it
    expect(await call).toEqual({ kind: 'not_accepted' });
    expect(Date.now() - started).toBeLessThan(TIMING.resultMs);
  });

  it('never touches the caller connection or its options', async () => {
    const caller = quiet(new Redis({ ...connection, commandTimeout: 50 }));
    try {
      const command = commandOf();
      const [outcome] = await Promise.all([
        sendThroughGateway(caller, command, 0, TIMING),
        fakeGateway(command, 0, { reply: (c) => sent(c) }),
      ]);
      expect(outcome).toMatchObject({ kind: 'result' });
      expect(caller.options.commandTimeout).toBe(50);
      expect(await caller.ping()).toBe('PONG'); // still open: the call closed only its own
    } finally {
      caller.disconnect();
    }
  });

  it('bounds its own connection even when the template retries forever', async () => {
    const caller = quiet(new Redis({ ...connection, maxRetriesPerRequest: null })); // like BullMQ
    const duplicate = vi.spyOn(caller, 'duplicate');
    try {
      const command = commandOf();
      const [outcome] = await Promise.all([
        sendThroughGateway(caller, command, 0, TIMING),
        fakeGateway(command, 0, { reply: (c) => sent(c) }),
      ]);
      expect(outcome).toMatchObject({ kind: 'result' });
      expect(duplicate).toHaveBeenCalledExactlyOnceWith(GATEWAY_REDIS_OPTIONS);
      const conn = duplicate.mock.results[0]!.value as Redis;
      expect(conn.options).toMatchObject({ maxRetriesPerRequest: 1, enableOfflineQueue: true });
      expect(conn.options.commandTimeout).toBeGreaterThanOrEqual(2_000);
      expect(caller.options.maxRetriesPerRequest).toBeNull();
    } finally {
      duplicate.mockRestore();
      caller.disconnect();
    }
  });

  it('answers no_result when the gateway claims but never replies', async () => {
    const command = commandOf();
    const started = Date.now();
    const [outcome] = await Promise.all([
      sendThroughGateway(core, command, 0, TIMING),
      fakeGateway(command, 0),
    ]);
    expect(outcome).toEqual({ kind: 'no_result' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(500);
  });

  it.each([
    ['another account', (c: SendCommand) => sent(c, { channelAccountId: uuidv7() })],
    ['another message', (c: SendCommand) => sent(c, { externalMessageId: uuidv7() })],
    ['another tenant', (c: SendCommand) => sent(c, { tenantId: uuidv7() })],
    ['an invalid result', () => ({ status: 'maybe' }) as unknown as SendResult],
  ])('treats a reply for %s as no_result (never not_accepted)', async (_name, reply) => {
    const command = commandOf();
    const [outcome] = await Promise.all([
      sendThroughGateway(core, command, 0, TIMING),
      fakeGateway(command, 0, { reply }),
    ]);
    expect(outcome).toEqual({ kind: 'no_result' });
  });

  it('a re-run never pushes again: gateway claim waits for the stored reply, core claim refuses', async () => {
    const command = commandOf(1);
    const { channelAccountId: account, externalMessageId: id } = command;
    await redis.set(zaloSendClaimKey(account, id, 1), ZALO_SEND_CLAIM_GATEWAY, 'EX', 60);
    await redis.set(zaloSendReplyKey(account, id, 1), JSON.stringify(sent(command)), 'EX', 60);
    for (let run = 0; run < 2; run += 1)
      // the reply box is read, never consumed: a re-run reads it
      expect(await sendThroughGateway(core, command, 1, TIMING)).toMatchObject({
        kind: 'result',
        result: { status: 'sent', externalMessageId: id },
      });
    expect(await redis.exists(zaloSendReplyKey(account, id, 1))).toBe(1);
    expect(await redis.llen(zaloSendCommandKey(account))).toBe(0);
    const fenced = commandOf();
    const fencedClaim = zaloSendClaimKey(fenced.channelAccountId, fenced.externalMessageId, 0);
    await redis.set(fencedClaim, ZALO_SEND_CLAIM_CORE, 'EX', 60);
    expect(await sendThroughGateway(core, fenced, 0, TIMING)).toEqual({ kind: 'not_accepted' });
    expect(await redis.llen(zaloSendCommandKey(fenced.channelAccountId))).toBe(0);
  });

  it('rejects before pushing an invalid command or attempt', async () => {
    const command = commandOf();
    await expect(
      sendThroughGateway(core, { ...command, content: { type: 'text', text: ' ' } }, 0, TIMING),
    ).rejects.toThrow();
    await expect(sendThroughGateway(core, command, 10, TIMING)).rejects.toThrow(TypeError);
    expect(await redis.llen(zaloSendCommandKey(command.channelAccountId))).toBe(0);
  });
});
