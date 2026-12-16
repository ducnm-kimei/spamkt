// S11-03a: customer proof code digest and secret tokens (no database).
import { createSecretKey, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  accountPhoneBinding,
  codeMatches,
  codePhoneBinding,
  customerProofKey,
  type CustomerCodeBinding,
  digestCustomerCode,
  digestSecretToken,
  newSecretToken,
} from '../../src/modules/portal/auth/customer-proof-crypto.js';

const key = customerProofKey(createSecretKey(randomBytes(48)));
const binding: CustomerCodeBinding = {
  tenantId: '0190a1b2-0000-7000-8000-000000000001',
  codeId: '0190a1b2-0000-7000-8000-000000000002',
  purpose: 'register',
  source: 'remote',
  phoneBidxHex: 'ab'.repeat(32),
  senderChannelAccountId: '0190a1b2-0000-7000-8000-000000000003',
  lookupUid: 'uid-1',
  lookupGlobalId: 'global-1',
  customerAccountId: '0190a1b2-0000-7000-8000-000000000004',
  customerId: '0190a1b2-0000-7000-8000-000000000005',
  issuedBy: '0190a1b2-0000-7000-8000-000000000006',
};
const CODE = '123456';

describe('digestCustomerCode', () => {
  it('is deterministic, 32 bytes, and matches in constant time', () => {
    const a = digestCustomerCode(key, binding, CODE);
    expect(a).toHaveLength(32);
    expect(digestCustomerCode(key, { ...binding }, CODE).equals(a)).toBe(true);
    expect(codeMatches(key, binding, CODE, a)).toBe(true);
    expect(codeMatches(key, binding, '654321', a)).toBe(false);
  });

  it('depends on the key and on every binding field', () => {
    const base = digestCustomerCode(key, binding, CODE);
    expect(
      digestCustomerCode(customerProofKey(createSecretKey(randomBytes(48))), binding, CODE).equals(
        base,
      ),
    ).toBe(false);
    const changes: Partial<CustomerCodeBinding>[] = [
      { tenantId: '0190a1b2-0000-7000-8000-0000000000a1' },
      { codeId: '0190a1b2-0000-7000-8000-0000000000a2' },
      { purpose: 'reset' },
      { source: 'counter' },
      { phoneBidxHex: 'cd'.repeat(32) },
      { senderChannelAccountId: '0190a1b2-0000-7000-8000-0000000000a3' },
      { lookupUid: 'uid-2' },
      { lookupGlobalId: 'global-2' },
      { customerAccountId: '0190a1b2-0000-7000-8000-0000000000a4' },
      { customerId: '0190a1b2-0000-7000-8000-0000000000a5' },
      { issuedBy: '0190a1b2-0000-7000-8000-0000000000a6' },
    ];
    for (const change of changes) {
      expect(digestCustomerCode(key, { ...binding, ...change }, CODE).equals(base)).toBe(false);
    }
    // An absent optional field is not the same as a present one.
    const without: { -readonly [K in keyof typeof binding]: (typeof binding)[K] } = { ...binding };
    delete without.issuedBy;
    expect(digestCustomerCode(key, without, CODE).equals(base)).toBe(false);
  });

  it('ignores UUID casing', () => {
    const upper = { ...binding, tenantId: binding.tenantId.toUpperCase() };
    expect(
      digestCustomerCode(key, upper, CODE).equals(digestCustomerCode(key, binding, CODE)),
    ).toBe(true);
  });

  it('length-prefixes fields so a boundary shift changes the digest', () => {
    const a = digestCustomerCode(key, { ...binding, lookupUid: 'a', lookupGlobalId: 'bc' }, CODE);
    const b = digestCustomerCode(key, { ...binding, lookupUid: 'ab', lookupGlobalId: 'c' }, CODE);
    expect(a.equals(b)).toBe(false);
  });

  it('refuses a code that is not six digits', () => {
    expect(() => digestCustomerCode(key, binding, '12345')).toThrow(TypeError);
    expect(() => digestCustomerCode(key, binding, '1234567')).toThrow(TypeError);
    expect(() => digestCustomerCode(key, binding, '12345a')).toThrow(TypeError);
    const stored = digestCustomerCode(key, binding, CODE);
    expect(codeMatches(key, binding, '12345', stored)).toBe(false);
  });

  it('treats a stored digest of the wrong size as a mismatch', () => {
    const stored = digestCustomerCode(key, binding, CODE);
    expect(codeMatches(key, binding, CODE, stored.subarray(0, 31))).toBe(false);
    expect(codeMatches(key, binding, CODE, Buffer.concat([stored, Buffer.from([0])]))).toBe(false);
  });
});

describe('secret tokens and bindings', () => {
  it('issues 43-character base64url tokens whose digest is SHA-256 of the token', () => {
    const { token, digest } = newSecretToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(digest).toHaveLength(32);
    expect(digestSecretToken(token).equals(digest)).toBe(true);
    expect(newSecretToken().token).not.toBe(token);
  });

  it('names the CryptoService bindings by table column and id', () => {
    expect(accountPhoneBinding('x')).toBe('customer_accounts.phone_enc:x');
    expect(codePhoneBinding('x')).toBe('customer_verification_codes.phone_enc:x');
  });
});
