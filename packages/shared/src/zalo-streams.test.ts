import { describe, expect, it } from 'vitest';
import { phoneLookupResultSchema, zaloGlobalIdSchema } from './messaging.ts';
import {
  zaloCoreAttemptsKey,
  ZALO_CORE_DEAD_LETTER_STREAM,
  CORE_DEAD_LETTER_CODES,
  zaloQrKey,
  zaloQrValueSchema,
  channelAccountCommandSchema,
  channelAccountCommandChannel,
  parseChannelAccountCommandChannel,
  zaloEventsStreamKey,
  parseZaloEventsStreamKey,
  zaloGatewayGroup,
  zaloPinnedKey,
  ZALO_SEND_COMMAND_PREFIX,
  ZALO_SEND_COMMAND_TTL_S,
  ZALO_SEND_MAX_ATTEMPT,
  zaloSendClaimKey,
  zaloSendCommandKey,
  zaloSendReplyKey,
  zaloSendRequestSchema,
  parseZaloSendCommandKey,
  ZALO_PROFILE_COMMAND_TTL_S,
  ZALO_PROFILE_WAIT_MS,
  zaloProfileCommandKey,
  zaloProfileReplyKey,
  zaloProfileRequestSchema,
  zaloProfileReplySchema,
} from './zalo-streams.ts';

const id = '0199a000-0000-7000-8000-0000000000a1';
describe('Zalo stream contract', () => {
  it('normalizes account keys and gateway groups and round trips', () => {
    expect(zaloEventsStreamKey(id.toUpperCase())).toBe(`zalo:events:${id}`);
    expect(zaloCoreAttemptsKey(id.toUpperCase())).toBe(`zalo:events:${id}:attempts:core`);
    expect(zaloPinnedKey(id.toUpperCase())).toBe(`zalo:pinned:${id}`);
    expect(zaloGatewayGroup(id.toUpperCase())).toBe(`gateway:${id}`);
    expect(parseZaloEventsStreamKey(zaloEventsStreamKey(id))).toBe(id);
  });
  it.each(['', 'dead', '../x', ` ${id}`, `${id}x`])('rejects invalid account ids (%j)', (input) => {
    for (const build of [
      zaloEventsStreamKey,
      zaloGatewayGroup,
      zaloPinnedKey,
      zaloCoreAttemptsKey,
    ]) {
      expect(() => build(input)).toThrow(TypeError);
      // Exact constant message also proves no supplied value is interpolated (including empty).
      expect(() => build(input)).toThrow(/^invalid channel account id$/);
    }
  });
  it.each([
    'zalo:events:dead',
    'zalo:events:streams',
    zaloPinnedKey(id),
    `zalo:events:${id.toUpperCase()}`,
    `zalo:events:${id}:attempts:gateway:${id}`,
    'zalo:events:',
  ])('ignores non-account keys (%s)', (key) => {
    expect(parseZaloEventsStreamKey(key)).toBeNull();
  });
});

describe('profile request/reply contract', () => {
  const requestId = '0199a000-0000-7000-8000-0000000000d4';
  const request = {
    version: 1,
    requestId,
    tenantId: id,
    channelAccountId: id,
    uid: 'u1',
    notAfter: 1_800_000_000_000,
  };
  it('uses validated lowercase account/request keys and bounded lifetimes', () => {
    expect(zaloProfileCommandKey(id.toUpperCase())).toBe(`zalo:profile:cmd:${id}`);
    expect(zaloProfileReplyKey(id.toUpperCase(), requestId.toUpperCase())).toBe(
      `zalo:profile:reply:${id}:${requestId}`,
    );
    expect(ZALO_PROFILE_COMMAND_TTL_S).toBe(60);
    expect(ZALO_PROFILE_WAIT_MS).toBe(10_000);
    expect(() => zaloProfileReplyKey(id, 'bad')).toThrow(TypeError);
    expect(() => zaloProfileCommandKey('bad')).toThrow(TypeError);
  });
  it('requires a strict versioned and scoped request', () => {
    expect(zaloProfileRequestSchema.parse(request)).toEqual(request);
    for (const patch of [
      { version: undefined },
      { version: 2 },
      { uid: '' },
      { uid: 'x'.repeat(129) },
      { requestId: 'bad' },
      { tenantId: 'bad' },
      { channelAccountId: 'bad' },
      { notAfter: 0 },
      { notAfter: 1.5 },
      { extra: true },
    ])
      expect(zaloProfileRequestSchema.safeParse({ ...request, ...patch }).success).toBe(false);
  });
  it('accepts only strict found, missing and known error replies', () => {
    for (const value of [
      { status: 'found', phone: '+84912345678', globalId: 'G_1-x' },
      { status: 'found', phone: null, globalId: null },
      { status: 'missing' },
      ...['rate_limited', 'not_connected', 'timeout', 'failed', 'unavailable'].map((code) => ({
        status: 'error',
        code,
      })),
    ])
      expect(zaloProfileReplySchema.parse(value)).toEqual(value);
    for (const value of [
      { status: 'missing', phone: null },
      { status: 'error', code: 'other' },
      { status: 'error', code: 'failed', uid: 'u1' },
      { status: 'found' },
      { status: 'found', phone: '0912345678', globalId: null },
      { status: 'found', phone: '+0123', globalId: null },
      { status: 'found', phone: null, globalId: 'bad id' },
    ])
      expect(zaloProfileReplySchema.safeParse(value).success).toBe(false);
  });
});

describe('zaloGlobalIdSchema (S11-01a, shared with the phone lookup)', () => {
  it('accepts 1-128 token characters and refuses anything else', () => {
    for (const ok of ['G_1-x', 'a', 'A'.repeat(128)])
      expect(zaloGlobalIdSchema.safeParse(ok).success).toBe(true);
    for (const bad of ['', 'bad id', 'A'.repeat(129), 'g/1', null])
      expect(zaloGlobalIdSchema.safeParse(bad).success).toBe(false);
    expect(zaloGlobalIdSchema.nullable().parse(null)).toBeNull();
  });
  it('is what lookup results and profile replies both validate', () => {
    const scope = {
      tenantId: '0192f0a0-0000-7000-8000-000000000001',
      channelAccountId: '0192f0a0-0000-7000-8000-00000000000a',
    };
    const found = { status: 'found', ...scope, uid: 'u1' };
    expect(phoneLookupResultSchema.safeParse({ ...found, globalId: 'G_1-x' }).success).toBe(true);
    expect(phoneLookupResultSchema.safeParse({ ...found, globalId: null }).success).toBe(true);
    expect(phoneLookupResultSchema.safeParse({ ...found, globalId: 'bad id' }).success).toBe(false);
  });
});

describe('QR and command contracts', () => {
  it('normalizes QR keys and refuses invalid ids without echoing them', () => {
    expect(zaloQrKey(id.toUpperCase())).toBe(`zalo:qr:${id}`);
    expect(() => zaloQrKey('secret')).toThrow(/^invalid channel account id$/);
  });
  it('accepts only a bounded PNG image and a strict scoped QR value', () => {
    const qr = { tenantId: id, image: 'iVBORw0KGgoAAA==', expiresAt: '2026-11-04T00:00:00Z' };
    expect(zaloQrValueSchema.safeParse(qr).success).toBe(true);
    for (const value of [
      { ...qr, extra: true },
      { ...qr, image: '/9j/abc' },
      { ...qr, image: 'iVBORw0KGgo' + 'A'.repeat(256 * 1024) },
    ])
      expect(zaloQrValueSchema.safeParse(value).success).toBe(false);
  });
  it('accepts only known commands and no extra fields', () => {
    const command = { channelAccountId: id, command: 'rescan' };
    expect(channelAccountCommandSchema.safeParse(command).success).toBe(true);
    for (const value of [
      { ...command, extra: true },
      { ...command, command: 'delete' },
    ])
      expect(channelAccountCommandSchema.safeParse(value).success).toBe(false);
  });
  it('round trips tenant channels and refuses foreign patterns', () => {
    expect(parseChannelAccountCommandChannel(channelAccountCommandChannel(id.toUpperCase()))).toBe(
      id,
    );
    for (const channel of [
      `t:${id}:other`,
      `t:${id.toUpperCase()}:channel_account.command`,
      't::channel_account.command',
      't:bad:channel_account.command',
    ])
      expect(parseChannelAccountCommandChannel(channel)).toBeNull();
  });
});

it('keeps the core dead letter separate and fixes its codes', () => {
  expect(ZALO_CORE_DEAD_LETTER_STREAM.startsWith('zalo:events:')).toBe(false);
  expect(CORE_DEAD_LETTER_CODES).toEqual([
    'invalid_data',
    'invalid_record',
    'scope_mismatch',
    'account_not_found',
    'invalid_event',
    'unsupported_event',
    'attempts_exhausted',
  ]);
});

describe('send command contract', () => {
  const msg = '0199a000-0000-7000-8000-0000000000b2';
  const command = {
    tenantId: '0199a000-0000-7000-8000-0000000000c3',
    channelAccountId: id,
    externalMessageId: msg,
    origin: 'staff',
    priority: 'manual',
    threadType: 'user',
    threadId: '123456789',
    content: { type: 'text', text: 'Xin chào' },
    quoteMsgId: null,
  };
  it('builds lowercase per-account keys and round trips the command key', () => {
    expect(ZALO_SEND_COMMAND_PREFIX).toBe('zalo:send:cmd:');
    expect(ZALO_SEND_COMMAND_TTL_S).toBeGreaterThan(0);
    expect(ZALO_SEND_COMMAND_TTL_S).toBeLessThanOrEqual(600); // minutes, not forever
    expect(zaloSendCommandKey(id.toUpperCase())).toBe(`zalo:send:cmd:${id}`);
    expect(zaloSendClaimKey(id.toUpperCase(), msg.toUpperCase(), 0)).toBe(
      `zalo:send:claim:${id}:${msg}:0`,
    );
    expect(zaloSendReplyKey(id, msg, ZALO_SEND_MAX_ATTEMPT)).toBe(`zalo:send:reply:${id}:${msg}:9`);
    expect(parseZaloSendCommandKey(zaloSendCommandKey(id))).toBe(id);
  });
  it.each(['', 'secret', `${id}x`])('refuses invalid ids (%j)', (bad) => {
    expect(() => zaloSendCommandKey(bad)).toThrow(TypeError);
    for (const build of [zaloSendClaimKey, zaloSendReplyKey]) {
      expect(() => build(bad, msg, 0)).toThrow(TypeError);
      expect(() => build(id, bad, 0)).toThrow(TypeError);
    }
  });
  it.each([-1, 10, 1.5, Number.NaN])('refuses attempt %d', (attempt) => {
    for (const build of [zaloSendClaimKey, zaloSendReplyKey])
      expect(() => build(id, msg, attempt)).toThrow(TypeError);
  });
  it.each([
    `zalo:send:cmd:${id.toUpperCase()}`,
    `zalo:events:${id}`,
    `zalo:send:claim:${id}`,
    'zalo:send:cmd:',
    `zalo:send:cmd:${id}:x`,
  ])('ignores non-command keys (%s)', (key) => {
    expect(parseZaloSendCommandKey(key)).toBeNull();
  });
  it('parses a strict versioned envelope only', () => {
    const request = { version: 1, attempt: 0, notAfter: 1_793_000_000_000, command };
    expect(zaloSendRequestSchema.safeParse(request).success).toBe(true);
    expect(zaloSendRequestSchema.safeParse({ ...request, attempt: 9 }).success).toBe(true);
    for (const value of [
      { ...request, extra: true },
      { ...request, version: 2 },
      { ...request, attempt: -1 },
      { ...request, attempt: 10 },
      { ...request, attempt: 1.5 },
      { version: 1, attempt: 0, command },
      { ...request, notAfter: 0 },
      { ...request, notAfter: 1.5 },
      { ...request, notAfter: '1793000000000' },
      { ...request, command: { ...command, extra: true } },
      { ...request, command: { ...command, content: { type: 'text', text: ' ' } } },
      { version: 1, attempt: 0, notAfter: 1_793_000_000_000 },
    ])
      expect(zaloSendRequestSchema.safeParse(value).success).toBe(false);
  });
});
