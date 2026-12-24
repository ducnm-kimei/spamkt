import { describe, expect, it } from 'vitest';
import { BINDING } from './crypto/envelope.ts';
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
  zaloSendMediaKey,
  zaloSendReplyKey,
  zaloSendRequestSchema,
  parseZaloSendCommandKey,
  ZALO_PROFILE_COMMAND_TTL_S,
  ZALO_PROFILE_WAIT_MS,
  zaloProfileCommandKey,
  zaloProfileReplyKey,
  zaloProfileRequestSchema,
  zaloProfileReplySchema,
  ZALO_VERIFY_COMMAND_PREFIX,
  ZALO_VERIFY_COMMAND_TTL_S,
  parseZaloVerifyCommandKey,
  zaloVerifyBinding,
  zaloVerifyClaimKey,
  zaloVerifyCommandKey,
  zaloVerifyPayloadSchema,
  zaloVerifyReplyKey,
  zaloVerifyRequestSchema,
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
      {
        status: 'found',
        phone: '+84912345678',
        globalId: 'G_1-x',
        avatarUrl: null,
        displayName: 'Chị Hoa',
      },
      { status: 'found', phone: null, globalId: null, avatarUrl: null, displayName: null },
      {
        status: 'found',
        phone: null,
        globalId: null,
        avatarUrl: 'https://s120-ava-talk.zadn.vn/a/b.jpg?x=1',
        displayName: null,
      },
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
      { status: 'found', phone: null, globalId: null, avatarUrl: null, extra: 1 },
    ])
      expect(zaloProfileReplySchema.safeParse(value).success).toBe(false);
  });
  it('parses a found reply without avatarUrl to null (S26-01)', () => {
    expect(
      zaloProfileReplySchema.parse({ status: 'found', phone: '+84912345678', globalId: 'G1' }),
    ).toEqual({
      status: 'found',
      phone: '+84912345678',
      globalId: 'G1',
      avatarUrl: null,
      displayName: null,
    });
  });
  it('parses the Zalo displayName and nulls an unusable one', () => {
    const base = { status: 'found', phone: '+84912345678', globalId: 'G1' };
    expect(
      zaloProfileReplySchema.parse({ ...base, displayName: '  Nguyễn Thu Hà  ' }),
    ).toMatchObject({ displayName: 'Nguyễn Thu Hà' });
    expect(zaloProfileReplySchema.parse({ ...base, displayName: '😀'.repeat(200) })).toMatchObject({
      displayName: '😀'.repeat(200),
    });
    for (const displayName of ['', '   ', 'có\u0000tên', 'x'.repeat(201), 42, {}, ['a']])
      expect(zaloProfileReplySchema.parse({ ...base, displayName })).toMatchObject({
        displayName: null,
      });
  });
  it('keeps a clean Zalo CDN avatar URL (fragment dropped) and nulls any other value', () => {
    const base = { status: 'found', phone: '+84912345678', globalId: 'G1' };
    expect(
      zaloProfileReplySchema.parse({
        ...base,
        avatarUrl: 'https://s120-ava-talk.zadn.vn/a/b.jpg?x=1#frag',
      }),
    ).toEqual({
      ...base,
      avatarUrl: 'https://s120-ava-talk.zadn.vn/a/b.jpg?x=1',
      displayName: null,
    });
    for (const avatarUrl of [
      'http://s120-ava-talk.zadn.vn/a.jpg',
      'https://evilzdn.vn/a.jpg',
      'https://evil.example/a.jpg',
      42,
      {},
    ])
      expect(zaloProfileReplySchema.parse({ ...base, avatarUrl })).toEqual({
        ...base,
        avatarUrl: null,
        displayName: null,
      });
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
    expect(zaloSendMediaKey(id.toUpperCase(), id.toUpperCase(), msg.toUpperCase())).toBe(
      `zalo:send:media:${id}:${id}:${msg}`,
    );
    expect(parseZaloSendCommandKey(zaloSendCommandKey(id))).toBe(id);
  });
  it.each(['', 'secret', `${id}x`])('refuses invalid ids (%j)', (bad) => {
    expect(() => zaloSendCommandKey(bad)).toThrow(TypeError);
    for (const build of [zaloSendClaimKey, zaloSendReplyKey]) {
      expect(() => build(bad, msg, 0)).toThrow(TypeError);
      expect(() => build(id, bad, 0)).toThrow(TypeError);
    }
    expect(() => zaloSendMediaKey(bad, id, msg)).toThrow(TypeError);
    expect(() => zaloSendMediaKey(id, bad, msg)).toThrow(TypeError);
    expect(() => zaloSendMediaKey(id, id, bad)).toThrow(TypeError);
  });
  it.each([-1, 10, 1.5, Number.NaN])('refuses attempt %d', (attempt) => {
    for (const build of [zaloSendClaimKey, zaloSendReplyKey])
      expect(() => build(id, msg, attempt)).toThrow(TypeError);
  });
  it.each([
    `zalo:send:cmd:${id.toUpperCase()}`,
    `zalo:events:${id}`,
    `zalo:send:claim:${id}`,
    `zalo:send:media:${id}:${id}:${msg}`,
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

describe('portal verification transport (S11-04a)', () => {
  const request = {
    version: 1,
    requestId: '0199a000-0000-7000-8000-0000000000b1',
    tenantId: '0199a000-0000-7000-8000-000000000001',
    channelAccountId: id,
    notAfter: 1_760_000_000_000,
    sealed: 'QUJD',
  };

  it('normalizes ids in keys and round trips the command key', () => {
    expect(zaloVerifyCommandKey(id.toUpperCase())).toBe(`${ZALO_VERIFY_COMMAND_PREFIX}${id}`);
    expect(parseZaloVerifyCommandKey(zaloVerifyCommandKey(id))).toBe(id);
    expect(zaloVerifyClaimKey(id.toUpperCase(), request.requestId.toUpperCase())).toBe(
      `zalo:verify:claim:${id}:${request.requestId}`,
    );
    expect(zaloVerifyReplyKey(id.toUpperCase(), request.requestId.toUpperCase())).toBe(
      `zalo:verify:reply:${id}:${request.requestId}`,
    );
  });

  it('parse rejects uppercase, garbage and the send prefix', () => {
    expect(
      parseZaloVerifyCommandKey(`${ZALO_VERIFY_COMMAND_PREFIX}${id.toUpperCase()}`),
    ).toBeNull();
    expect(parseZaloVerifyCommandKey(`${ZALO_VERIFY_COMMAND_PREFIX}garbage`)).toBeNull();
    expect(parseZaloVerifyCommandKey(zaloSendCommandKey(id))).toBeNull();
    expect(parseZaloVerifyCommandKey('')).toBeNull();
  });

  it('builders throw TypeError on a non-uuid', () => {
    expect(() => zaloVerifyCommandKey('nope')).toThrow(TypeError);
    expect(() => zaloVerifyClaimKey('nope', request.requestId)).toThrow(TypeError);
    expect(() => zaloVerifyClaimKey(id, 'nope')).toThrow(TypeError);
    expect(() => zaloVerifyReplyKey(id, 'nope')).toThrow(TypeError);
    expect(() => zaloVerifyBinding('nope')).toThrow(TypeError);
  });

  it('binds the envelope to the lowercased request id', () => {
    const binding = zaloVerifyBinding(request.requestId.toUpperCase());
    expect(binding).toBe(`customer_verification_codes.delivery:${request.requestId}`);
    expect(BINDING.test(binding)).toBe(true);
  });

  it('request schema accepts the contract and rejects drift', () => {
    expect(zaloVerifyRequestSchema.safeParse(request).success).toBe(true);
    expect(zaloVerifyRequestSchema.safeParse({ ...request, code: '123456' }).success).toBe(false);
    const noSealed: Record<string, unknown> = { ...request };
    delete noSealed.sealed;
    expect(zaloVerifyRequestSchema.safeParse(noSealed).success).toBe(false);
    expect(
      zaloVerifyRequestSchema.safeParse({ ...request, sealed: 'A'.repeat(1_025) }).success,
    ).toBe(false);
    expect(
      zaloVerifyRequestSchema.safeParse({ ...request, sealed: 'A'.repeat(1_024) }).success,
    ).toBe(true);
    expect(zaloVerifyRequestSchema.safeParse({ ...request, sealed: 'not base64!' }).success).toBe(
      false,
    );
    expect(zaloVerifyRequestSchema.safeParse({ ...request, notAfter: 0 }).success).toBe(false);
  });

  it('payload schema takes exactly a 6-digit code and a uid', () => {
    expect(
      zaloVerifyPayloadSchema.safeParse({ code: '123456', uid: '1000000000000000001' }).success,
    ).toBe(true);
    expect(
      zaloVerifyPayloadSchema.safeParse({ code: '12345', uid: '1000000000000000001' }).success,
    ).toBe(false);
    expect(
      zaloVerifyPayloadSchema.safeParse({ code: '123456', uid: '1000000000000000001', x: 1 })
        .success,
    ).toBe(false);
    expect(ZALO_VERIFY_COMMAND_TTL_S).toBe(60);
  });
});
