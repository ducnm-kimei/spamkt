// Login OTP code generation and digest (S1-11a): format, binding, domain separation, fake channel.
import { createSecretKey, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { limiterKey } from '../../src/modules/auth/login-limiter.js';
import {
  digestOtpCode,
  generateOtpCode,
  otpCodeMatches,
  otpDigestKey,
  type OtpBinding,
} from '../../src/modules/auth/otp-crypto.js';
import { unavailableOtpChannel } from '../../src/modules/auth/otp-channel.js';
import { FakeOtpChannel } from '../support/fake-otp-channel.js';

const secret = () => createSecretKey(randomBytes(48));
const binding: OtpBinding = {
  tenantId: '0190a1b2-0000-7000-8000-000000000001',
  userId: '0190a1b2-0000-7000-8000-000000000002',
  challengeId: '0190a1b2-0000-7000-8000-000000000003',
  sessionDraftId: '0190a1b2-0000-7000-8000-000000000004',
  credentialHash: '$argon2id$v=19$m=19456,t=2,p=1$abc$def',
};

describe('generateOtpCode', () => {
  it('is always six digits and keeps leading zeroes', () => {
    const codes = Array.from({ length: 500 }, generateOtpCode);
    expect(codes.every((c) => /^[0-9]{6}$/.test(c))).toBe(true);
    expect(new Set(codes).size).toBeGreaterThan(450);
  });
});

describe('digestOtpCode', () => {
  const key = otpDigestKey(secret());

  it('is a stable 32-byte keyed digest that matches only the right code', () => {
    const digest = digestOtpCode(key, binding, '012345');
    expect(digest).toHaveLength(32);
    expect(digestOtpCode(key, binding, '012345').equals(digest)).toBe(true);
    expect(otpCodeMatches(key, binding, '012345', digest)).toBe(true);
    expect(otpCodeMatches(key, binding, '012346', digest)).toBe(false);
    expect(digest.toString('hex')).not.toContain('012345');
  });

  it('is bound to tenant, user, challenge, draft and credential hash', () => {
    const digest = digestOtpCode(key, binding, '012345');
    for (const field of Object.keys(binding) as (keyof OtpBinding)[]) {
      const other = { ...binding, [field]: `${binding[field]}x` };
      expect(otpCodeMatches(key, other, '012345', digest), field).toBe(false);
    }
  });

  it('length-prefixes fields so boundaries cannot shift', () => {
    const a = digestOtpCode(key, { ...binding, userId: 'ab', challengeId: 'c' }, '000000');
    const b = digestOtpCode(key, { ...binding, userId: 'a', challengeId: 'bc' }, '000000');
    expect(a.equals(b)).toBe(false);
  });

  it('depends on the secret and is separated from the login limiter key', () => {
    const s = secret();
    const digest = digestOtpCode(otpDigestKey(s), binding, '012345');
    expect(otpCodeMatches(otpDigestKey(secret()), binding, '012345', digest)).toBe(false);
    expect(otpDigestKey(s).export().equals(limiterKey(s).export())).toBe(false);
    expect(otpDigestKey(s).export().equals(otpDigestKey(s).export())).toBe(true);
  });

  it('treats a malformed code or stored value as a mismatch, and refuses to digest one', () => {
    const digest = digestOtpCode(key, binding, '012345');
    expect(otpCodeMatches(key, binding, '12345', digest)).toBe(false);
    expect(otpCodeMatches(key, binding, '012345', digest.subarray(1))).toBe(false);
    expect(() => digestOtpCode(key, binding, 'abcdef')).toThrow(TypeError);
  });
});

describe('OtpChannel', () => {
  it('runtime channel is unavailable and rejects delivery', async () => {
    expect(unavailableOtpChannel.available).toBe(false);
    await expect(
      unavailableOtpChannel.deliver({ ...binding, code: '012345', expiresAt: new Date() }),
    ).rejects.toThrow('No OTP channel');
  });

  it('fake channel captures deliveries and can fail', async () => {
    const fake = new FakeOtpChannel();
    const delivery = {
      tenantId: binding.tenantId,
      userId: binding.userId,
      challengeId: binding.challengeId,
      code: '012345',
      expiresAt: new Date(),
    };
    await fake.deliver(delivery);
    expect(fake.last?.code).toBe('012345');
    fake.failWith = new Error('down');
    await expect(fake.deliver(delivery)).rejects.toThrow('down');
    expect(fake.deliveries).toHaveLength(1);
  });
});
