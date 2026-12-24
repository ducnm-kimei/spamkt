import { describe, expect, it } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import {
  PORTAL_STAFF_ERROR_CODES,
  PORTAL_STAFF_STATES,
  PORTAL_DELIVERY_RESULTS,
  portalConversationCodeBodySchema,
  portalConversationCodeSchema,
  portalStaffCodeBodySchema,
  portalStaffCodeRevealSchema,
  portalStaffCodeSchema,
  portalStaffRevokeSchema,
  portalStaffStatusSchema,
} from './portal-staff.ts';

const phone = { identityId: uuidv7(), masked: '09xx xxx 678' };
const status = {
  state: 'available' as const,
  hasAccount: true,
  used: true,
  lastLoginAt: '2026-12-17T03:04:05.000Z',
  liveSessions: 2,
  phones: [phone],
};

describe('portal staff contracts', () => {
  it('pins the error codes and states', () => {
    expect(PORTAL_STAFF_ERROR_CODES).toEqual({
      PORTAL_CUSTOMER_NO_PHONE: 'PORTAL_CUSTOMER_NO_PHONE',
      PORTAL_PHONE_REQUIRED: 'PORTAL_PHONE_REQUIRED',
      PORTAL_CODE_NOT_APPLICABLE: 'PORTAL_CODE_NOT_APPLICABLE',
      PORTAL_CODE_UNAVAILABLE: 'PORTAL_CODE_UNAVAILABLE',
      PORTAL_CONFIRM_MISMATCH: 'PORTAL_CONFIRM_MISMATCH',
      PORTAL_CONVERSATION_NOT_ELIGIBLE: 'PORTAL_CONVERSATION_NOT_ELIGIBLE',
      PORTAL_CHANNEL_UNAVAILABLE: 'PORTAL_CHANNEL_UNAVAILABLE',
    });
    expect(PORTAL_STAFF_STATES).toEqual(['available', 'disabled', 'suspended']);
  });

  it('accepts a status with 0..20 phones and rejects anything outside the contract', () => {
    expect(portalStaffStatusSchema.parse(status)).toEqual(status);
    expect(
      portalStaffStatusSchema.parse({ ...status, lastLoginAt: null, liveSessions: 0, phones: [] }),
    ).toMatchObject({ lastLoginAt: null, liveSessions: 0, phones: [] });
    expect(
      portalStaffStatusSchema.parse({
        ...status,
        phones: Array.from({ length: 20 }, () => ({ identityId: uuidv7(), masked: 'xxxx' })),
      }).phones,
    ).toHaveLength(20);
    for (const bad of [
      { ...status, state: 'plan_missing' },
      { ...status, liveSessions: -1 },
      { ...status, lastLoginAt: '2026-12-17' },
      { ...status, phones: Array.from({ length: 21 }, () => phone) },
      { ...status, phones: [{ identityId: 'not-a-uuid', masked: 'x' }] },
      { ...status, phones: [{ identityId: uuidv7(), masked: 'x', phone: '0912345678' }] },
      { ...status, extra: true },
    ])
      expect(portalStaffStatusSchema.safeParse(bad).success).toBe(false);
  });

  it('validates the code body: purpose and an optional phone identity id', () => {
    for (const purpose of ['register', 'reset']) {
      expect(portalStaffCodeBodySchema.parse({ purpose })).toEqual({ purpose });
      expect(portalStaffCodeBodySchema.parse({ purpose, phoneIdentityId: uuidv7() })).toEqual({
        purpose,
        phoneIdentityId: expect.any(String),
      });
    }
    for (const bad of [
      {},
      { purpose: 'login' },
      { purpose: 'register', phoneIdentityId: 'not-a-uuid' },
      { purpose: 'register', extra: true },
    ])
      expect(portalStaffCodeBodySchema.safeParse(bad).success).toBe(false);
  });

  it('accepts the masked issue reply only, never a code', () => {
    const code = {
      codeId: uuidv7(),
      purpose: 'register',
      expiresAt: '2026-12-17T03:19:05.000Z',
      masked: 'XXXXXX',
      phoneMasked: '09xx xxx 321',
    };
    expect(portalStaffCodeSchema.parse(code)).toEqual(code);
    for (const bad of [
      { ...code, code: '012345' },
      { ...code, masked: '123456' },
      { ...code, codeId: 'not-a-uuid' },
      { ...code, purpose: 'login' },
      { ...code, expiresAt: 'tomorrow' },
      { ...code, extra: true },
    ])
      expect(portalStaffCodeSchema.safeParse(bad).success).toBe(false);
  });

  it('accepts a six-digit reveal reply only', () => {
    const reveal = { code: '012345', expiresAt: '2026-12-17T03:19:05.000Z' };
    expect(portalStaffCodeRevealSchema.parse(reveal)).toEqual(reveal);
    for (const bad of [
      { ...reveal, code: '12345' },
      { ...reveal, code: '1234567' },
      { ...reveal, code: '12345a' },
      { ...reveal, expiresAt: 'tomorrow' },
      { ...reveal, extra: true },
    ])
      expect(portalStaffCodeRevealSchema.safeParse(bad).success).toBe(false);
  });

  it('accepts a non-negative integer revoked count only', () => {
    expect(portalStaffRevokeSchema.parse({ revoked: 0 })).toEqual({ revoked: 0 });
    expect(portalStaffRevokeSchema.parse({ revoked: 12 })).toEqual({ revoked: 12 });
    for (const bad of [
      {},
      { revoked: -1 },
      { revoked: 1.5 },
      { revoked: '1' },
      { revoked: 0, x: 1 },
    ])
      expect(portalStaffRevokeSchema.safeParse(bad).success).toBe(false);
  });

  it('validates the conversation code body: strict, with the confirmed customer id', () => {
    const confirmedCustomerId = uuidv7();
    expect(
      portalConversationCodeBodySchema.parse({ purpose: 'register', confirmedCustomerId }),
    ).toEqual({ purpose: 'register', confirmedCustomerId });
    expect(
      portalConversationCodeBodySchema.safeParse({
        purpose: 'reset',
        confirmedCustomerId,
        phoneIdentityId: uuidv7(),
      }).success,
    ).toBe(true);
    for (const bad of [
      { purpose: 'register' },
      { purpose: 'register', confirmedCustomerId: 'not-a-uuid' },
      { purpose: 'login', confirmedCustomerId },
      { purpose: 'register', confirmedCustomerId, uid: '123' },
      { purpose: 'register', confirmedCustomerId, channelAccountId: uuidv7() },
      { purpose: 'register', confirmedCustomerId, phone: '0912345678' },
    ])
      expect(portalConversationCodeBodySchema.safeParse(bad).success).toBe(false);
  });

  it('keeps the conversation code reply free of the code', () => {
    expect(PORTAL_DELIVERY_RESULTS).toEqual(['sent', 'not_sent', 'unknown']);
    const reply = {
      codeId: uuidv7(),
      expiresAt: '2026-12-18T03:04:05.000Z',
      masked: 'XXXXXX' as const,
      delivery: 'sent' as const,
    };
    expect(portalConversationCodeSchema.parse(reply)).toEqual(reply);
    for (const bad of [
      { ...reply, code: '123456' },
      { ...reply, delivery: 'ok' },
      { ...reply, masked: '123456' },
    ])
      expect(portalConversationCodeSchema.safeParse(bad).success).toBe(false);
  });
});
