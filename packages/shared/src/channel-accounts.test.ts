import { describe, expect, it } from 'vitest';
import {
  channelAccountSchema,
  channelAccountListQuerySchema,
  channelAccountCreateRequestSchema,
  channelAccountRescanRequestSchema,
  channelAccountQrImageSchema,
  channelAccountQrSchema,
} from './channel-accounts.ts';
import { MAX_ZALO_QR_IMAGE_CHARS } from './zalo-streams.ts';

const id = '019a5330-0000-7000-8000-000000000001';
const account = {
  id,
  branchId: id,
  kind: 'zalo_personal',
  desiredState: 'running',
  sessionState: 'qr_required',
  statusReason: null,
  statusChangedAt: '2026-11-05T00:00:00Z',
  lastConnectedAt: null,
  displayName: null,
  createdAt: '2026-11-05T00:00:00Z',
};
describe('channel account contracts', () => {
  it.each(['selfUid', 'sessionEnc', 'sendLimits'])('rejects private field %s', (key) => {
    expect(channelAccountSchema.safeParse({ ...account, [key]: 'private' }).success).toBe(false);
  });
  it('accepts the public account', () => {
    expect(channelAccountSchema.parse(account)).toEqual(account);
  });
  it.each(['0', '101', 'abc'])('rejects limit %s', (limit) => {
    expect(channelAccountListQuerySchema.safeParse({ limit }).success).toBe(false);
  });
  it('defaults the page size and parses valid filters', () => {
    expect(channelAccountListQuerySchema.parse({}).limit).toBe(50);
    expect(
      channelAccountListQuerySchema.parse({ limit: '100', cursor: id, branchId: id }).limit,
    ).toBe(100);
  });
  it.each(['cursor', 'branchId'])('rejects invalid %s', (key) => {
    expect(channelAccountListQuerySchema.safeParse({ [key]: 'invalid' }).success).toBe(false);
  });
  it('does not accept a caller-selected kind', () => {
    expect(channelAccountCreateRequestSchema.parse({ branchId: id })).toEqual({ branchId: id });
    expect(
      channelAccountCreateRequestSchema.safeParse({ branchId: id, kind: 'zalo_oa' }).success,
    ).toBe(false);
  });
  it('bounds rescan input', () => {
    expect(channelAccountRescanRequestSchema.parse({})).toEqual({});
    expect(channelAccountRescanRequestSchema.parse({ confirm: true })).toEqual({ confirm: true });
    for (const value of [{ confirm: 'yes' }, { extra: true }]) {
      expect(channelAccountRescanRequestSchema.safeParse(value).success).toBe(false);
    }
  });
  it('bounds PNG QR images and allows an absent QR', () => {
    const expiresAt = '2026-11-05T00:00:00Z';
    for (const image of ['aGVsbG8=', 'iVBORw0KGgo' + 'A'.repeat(MAX_ZALO_QR_IMAGE_CHARS)]) {
      expect(channelAccountQrImageSchema.safeParse({ image, expiresAt }).success).toBe(false);
    }
    expect(channelAccountQrImageSchema.parse({ image: 'iVBORw0KGgo=', expiresAt }).image).toBe(
      'iVBORw0KGgo=',
    );
    expect(
      channelAccountQrSchema.parse({
        id,
        sessionState: 'qr_required',
        statusReason: null,
        qr: null,
      }).qr,
    ).toBeNull();
  });
});
