import { describe, expect, it } from 'vitest';
import { parseZaloProfile, zaloPhoneToE164 } from './profile.js';

const UID = '7100000000000000042';

describe('zaloPhoneToE164', () => {
  it.each(['84912345678', '0912345678', '+84 912 345 678'])('reads %s as +84912345678', (raw) => {
    expect(zaloPhoneToE164(raw)).toBe('+84912345678');
  });

  it.each(['', 'abc', 123, null, undefined, '84123', '912345678', '8491234567890'])(
    'gives null for %s',
    (raw) => {
      expect(zaloPhoneToE164(raw)).toBeNull();
    },
  );
});

describe('parseZaloProfile', () => {
  const answer = (entry: Record<string, unknown>, key = UID) => ({
    changed_profiles: { [key]: entry },
  });

  it('reads the phone and globalId of the uid asked for', () => {
    const raw = answer({ userId: UID, phoneNumber: '84912345678', globalId: 'G7AB-c_9' });
    expect(parseZaloProfile(raw, UID)).toEqual({ phone: '+84912345678', globalId: 'G7AB-c_9' });
  });

  it('finds the entry by userId, not by key', () => {
    const raw = answer({ userId: UID, globalId: 'G1' }, `${UID}_0`);
    expect(parseZaloProfile(raw, UID)).toEqual({ phone: null, globalId: 'G1' });
  });

  it('gives a stranger (no phoneNumber) a null phone and keeps the globalId', () => {
    expect(parseZaloProfile(answer({ userId: UID, globalId: 'G1' }), UID)).toEqual({
      phone: null,
      globalId: 'G1',
    });
  });

  it.each([
    ['another uid', answer({ userId: '7100000000000000043', phoneNumber: '0912345678' })],
    ['an empty map', { changed_profiles: {} }],
    ['a non-object map', { changed_profiles: 'x' }],
    ['a null map', { changed_profiles: null }],
    ['no map', {}],
    ['null', null],
    ['a string', 'x'],
    ['a numeric userId', answer({ userId: Number(UID) })],
  ])('gives null for %s', (_name, raw) => {
    expect(parseZaloProfile(raw, UID)).toBeNull();
  });

  it.each([
    ['odd characters', 'G1/../x'],
    ['spaces', 'G 1'],
    ['over 128 characters', 'a'.repeat(129)],
    ['an empty string', ''],
    ['a number', 12],
  ])('drops a globalId with %s', (_name, globalId) => {
    const raw = answer({ userId: UID, phoneNumber: '0912345678', globalId });
    expect(parseZaloProfile(raw, UID)).toEqual({ phone: '+84912345678', globalId: null });
  });

  it('keeps a 128-character globalId', () => {
    const globalId = 'a'.repeat(128);
    expect(parseZaloProfile(answer({ userId: UID, globalId }), UID)?.globalId).toBe(globalId);
  });

  it('never throws on a hostile answer', () => {
    const hostile = {
      get changed_profiles(): unknown {
        throw new Error('0912345678');
      },
    };
    expect(parseZaloProfile(hostile, UID)).toBeNull();
  });
});
