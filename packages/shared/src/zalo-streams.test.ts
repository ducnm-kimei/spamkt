import { describe, expect, it } from 'vitest';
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
