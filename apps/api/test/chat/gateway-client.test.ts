// The core end of the send command path (S2-14b) on the Compose Valkey. The "gateway" here is a fake
// written in the test (BRPOP, claim, reply, or deliberately not): no gateway, no Zalo (invariant 10).
// Random account UUIDs isolate runs; every key created is deleted afterwards (no KEYS, no FLUSH).
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  type SendCommand,
  type SendResult,
  ZALO_SEND_CLAIM_CORE,
  ZALO_SEND_CLAIM_GATEWAY,
  zaloSendClaimKey,
  zaloSendCommandKey,
  zaloSendReplyKey,
  zaloSendRequestSchema,
} from '@spamkt/shared';
import { sendThroughGateway } from '../../src/modules/chat/send/gateway-client.js';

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
const core = quiet(new Redis(connection)); // the caller's dedicated (blocking) connection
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
    await redis.lpush(replyKey, JSON.stringify(o.reply(envelope.command)));
  }
  return { envelope, raw: JSON.parse(popped[1]) as unknown };
}

describe('sendThroughGateway', () => {
  it('pushes exactly { version, attempt, command } and returns the matching reply', async () => {
    const command = commandOf(3);
    const [outcome, popped] = await Promise.all([
      sendThroughGateway(core, command, 3, TIMING),
      fakeGateway(command, 3, { reply: (c) => sent(c) }),
    ]);
    expect(popped.raw).toEqual({ version: 1, attempt: 3, command });
    expect(popped.envelope).toEqual({ version: 1, attempt: 3, command });
    expect(outcome).toMatchObject({
      kind: 'result',
      result: { status: 'sent', externalMessageId: command.externalMessageId, cliMsgId: '2002' },
    });
  });

  it('fences with core and answers not_accepted when nobody takes the command', async () => {
    const command = commandOf();
    const started = Date.now();
    expect(await sendThroughGateway(core, command, 0, TIMING)).toEqual({ kind: 'not_accepted' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    const claimKey = zaloSendClaimKey(command.channelAccountId, command.externalMessageId, 0);
    expect(await redis.get(claimKey)).toBe(ZALO_SEND_CLAIM_CORE);
    expect(await redis.ttl(claimKey)).toBeGreaterThan(0);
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
    await redis.lpush(zaloSendReplyKey(account, id, 1), JSON.stringify(sent(command)));
    expect(await sendThroughGateway(core, command, 1, TIMING)).toMatchObject({
      kind: 'result',
      result: { status: 'sent', externalMessageId: id },
    });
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
