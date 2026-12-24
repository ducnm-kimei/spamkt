// S11-04c: the core end of the portal code delivery against a real Redis/Valkey. The test plays the
// gateway: it pops the command, reads the envelope and writes claim and reply keys by hand. No
// database, no Zalo; the sealed blob is random bytes (the dispatcher test covers the real seal).
import { randomBytes } from 'node:crypto';
import {
  sendResultSchema,
  ZALO_VERIFY_COMMAND_TTL_S,
  zaloVerifyClaimKey,
  zaloVerifyCommandKey,
  zaloVerifyReplyKey,
  zaloVerifyRequestSchema,
} from '@spamkt/shared';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  classifyDelivery,
  type DeliveryInput,
  deliverCode,
} from '../../src/modules/portal/auth/code-delivery.client.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { config } from '../support/session-http.js';

const TIMING = { acceptMs: 200, resultMs: 400 };
const LONG = { acceptMs: 3_000, resultMs: 3_000 };
let redis: Redis;
const touched = new Set<string>();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(() => {
  redis = new Redis(redisOptions(config.redis));
});
afterEach(async () => {
  if (touched.size > 0) await redis.del(...touched);
  touched.clear();
});
afterAll(() => {
  redis.disconnect();
});

function fresh(over: Partial<DeliveryInput> = {}) {
  const input: DeliveryInput = {
    tenantId: uuidv7(),
    channelAccountId: uuidv7(),
    requestId: uuidv7(),
    sealed: randomBytes(48),
    ...over,
  };
  const keys = {
    cmd: zaloVerifyCommandKey(input.channelAccountId),
    claim: zaloVerifyClaimKey(input.channelAccountId, input.requestId),
    reply: zaloVerifyReplyKey(input.channelAccountId, input.requestId),
  };
  for (const key of Object.values(keys)) touched.add(key);
  return { input, keys };
}
const resultJson = (
  i: DeliveryInput,
  over: Partial<{ tenantId: string; channelAccountId: string; externalMessageId: string }> = {},
) =>
  JSON.stringify(
    sendResultSchema.parse({
      status: 'sent',
      tenantId: i.tenantId,
      channelAccountId: i.channelAccountId,
      externalMessageId: i.requestId,
      externalEventId: null,
      cliMsgId: null,
      sentAt: null,
      ...over,
    }),
  );
/** The gateway's first step: the command that was pushed. */
async function popCommand(cmdKey: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const value = await redis.rpop(cmdKey);
    if (value !== null) return value;
    await sleep(20);
  }
  throw new Error('no command was pushed');
}

describe('deliverCode', () => {
  it('pushes one envelope of ids and a sealed blob and returns the gateway reply', async () => {
    const { input, keys } = fresh();
    const pending = deliverCode(redis, input, LONG);
    while ((await redis.llen(keys.cmd)) === 0) await sleep(20);
    const ttl = await redis.ttl(keys.cmd);
    const raw = await popCommand(keys.cmd);
    const request = zaloVerifyRequestSchema.parse(JSON.parse(raw));
    expect(Object.keys(JSON.parse(raw) as object).sort()).toEqual(
      ['channelAccountId', 'notAfter', 'requestId', 'sealed', 'tenantId', 'version'].sort(),
    );
    expect(request).toMatchObject({
      version: 1,
      requestId: input.requestId,
      tenantId: input.tenantId,
      channelAccountId: input.channelAccountId,
      sealed: input.sealed.toString('base64'),
    });
    expect(request.notAfter).toBeGreaterThan(Date.now());
    expect(request.notAfter).toBeLessThanOrEqual(Date.now() + LONG.acceptMs);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(ZALO_VERIFY_COMMAND_TTL_S);
    await redis.set(keys.claim, 'gateway', 'EX', 60);
    await redis.set(keys.reply, resultJson(input), 'EX', 60);
    const outcome = await pending;
    expect(outcome).toMatchObject({ kind: 'result', result: { status: 'sent' } });
  });

  it('answers a failed reply as a result, left to the caller to classify', async () => {
    const { input, keys } = fresh();
    const pending = deliverCode(redis, input, LONG);
    await popCommand(keys.cmd);
    await redis.set(
      keys.reply,
      JSON.stringify({
        status: 'failed',
        tenantId: input.tenantId,
        channelAccountId: input.channelAccountId,
        externalMessageId: input.requestId,
        error: 'blocked',
        retryable: false,
      }),
      'EX',
      60,
    );
    expect(await pending).toMatchObject({
      kind: 'result',
      result: { status: 'failed', error: 'blocked' },
    });
  });

  for (const [name, over] of [
    ['another request', { externalMessageId: uuidv7() }],
    ['another tenant', { tenantId: uuidv7() }],
    ['another account', { channelAccountId: uuidv7() }],
  ] as const)
    it(`treats a reply of ${name} as no_result`, async () => {
      const { input, keys } = fresh();
      const pending = deliverCode(redis, input, LONG);
      await popCommand(keys.cmd);
      await redis.set(keys.reply, resultJson(input, over), 'EX', 60);
      expect(await pending).toEqual({ kind: 'no_result' });
    });

  it('treats a malformed reply as no_result', async () => {
    const { input, keys } = fresh();
    const pending = deliverCode(redis, input, LONG);
    await popCommand(keys.cmd);
    await redis.set(keys.reply, '{"status":"sent"', 'EX', 60);
    expect(await pending).toEqual({ kind: 'no_result' });
  });

  it('fences with a core claim and removes the command when nobody takes it in time', async () => {
    const { input, keys } = fresh();
    expect(await deliverCode(redis, input, TIMING)).toEqual({ kind: 'not_accepted' });
    expect(await redis.get(keys.claim)).toBe('core');
    expect(await redis.llen(keys.cmd)).toBe(0);
    // A reply that arrives late is ignored: the same code is never pushed again.
    await redis.set(keys.reply, resultJson(input), 'EX', 60);
    expect(await deliverCode(redis, input, TIMING)).toEqual({ kind: 'not_accepted' });
    expect(await redis.llen(keys.cmd)).toBe(0);
  });

  it('pushes nothing when the gateway already holds the claim and waits for its reply', async () => {
    const { input, keys } = fresh();
    await redis.set(keys.claim, 'gateway', 'EX', 60);
    const pending = deliverCode(redis, input, LONG);
    await sleep(150);
    expect(await redis.llen(keys.cmd)).toBe(0);
    await redis.set(keys.reply, resultJson(input), 'EX', 60);
    expect(await pending).toMatchObject({ kind: 'result', result: { status: 'sent' } });
  });

  it('answers no_result when the gateway holds the claim and never replies', async () => {
    const { input, keys } = fresh();
    await redis.set(keys.claim, 'gateway', 'EX', 60);
    expect(await deliverCode(redis, input, TIMING)).toEqual({ kind: 'no_result' });
    expect(await redis.llen(keys.cmd)).toBe(0);
  });

  it('answers not_accepted without a push when the core already holds the claim', async () => {
    const { input, keys } = fresh();
    await redis.set(keys.claim, 'core', 'EX', 60);
    expect(await deliverCode(redis, input, TIMING)).toEqual({ kind: 'not_accepted' });
    expect(await redis.llen(keys.cmd)).toBe(0);
  });

  it('rejects a bad id or an oversized payload with a TypeError before any I/O', async () => {
    const { input, keys } = fresh();
    await expect(
      deliverCode(redis, { ...input, requestId: 'not-a-uuid' }, TIMING),
    ).rejects.toBeInstanceOf(TypeError);
    await expect(
      deliverCode(redis, { ...input, sealed: randomBytes(2_000) }, TIMING),
    ).rejects.toThrow(new TypeError('invalid verification payload'));
    expect(await redis.llen(keys.cmd)).toBe(0);
    expect(await redis.exists(keys.claim)).toBe(0);
  });
});

describe('classifyDelivery', () => {
  const base = {
    tenantId: uuidv7(),
    channelAccountId: uuidv7(),
    externalMessageId: uuidv7(),
    externalEventId: null,
    cliMsgId: null,
    sentAt: null,
  };
  const failed = (error: string) => ({
    kind: 'result' as const,
    result: sendResultSchema.parse({ status: 'failed', ...base, error, retryable: false }),
  });

  it('maps every delivery outcome to sent, not_sent or unknown', () => {
    expect(classifyDelivery({ kind: 'not_accepted' })).toBe('not_sent');
    expect(classifyDelivery({ kind: 'no_result' })).toBe('unknown');
    expect(
      classifyDelivery({
        kind: 'result',
        result: sendResultSchema.parse({ status: 'sent', ...base }),
      }),
    ).toBe('sent');
    expect(classifyDelivery(failed('unknown'))).toBe('unknown');
    for (const error of ['not_connected', 'rate_limited', 'blocked', 'invalid_recipient'])
      expect(classifyDelivery(failed(error))).toBe('not_sent');
  });
});
