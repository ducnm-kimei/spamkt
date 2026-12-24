import { describe, expect, it } from 'vitest';
import { parseZaloProfile, zaloPhoneToE164, parseZaloProfiles } from './profile.js';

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

  it('reads the phone, globalId and displayName of the uid asked for', () => {
    const raw = answer({
      userId: UID,
      phoneNumber: '84912345678',
      globalId: 'G7AB-c_9',
      displayName: '  Nguyễn Thu Hà  ',
    });
    expect(parseZaloProfile(raw, UID)).toEqual({
      phone: '+84912345678',
      globalId: 'G7AB-c_9',
      avatarUrl: null,
      displayName: 'Nguyễn Thu Hà',
    });
  });

  it('finds the entry by userId, not by key', () => {
    const raw = answer({ userId: UID, globalId: 'G1' }, `${UID}_0`);
    expect(parseZaloProfile(raw, UID)).toEqual({
      phone: null,
      globalId: 'G1',
      avatarUrl: null,
      displayName: null,
    });
  });

  it('gives a stranger (no phoneNumber) a null phone and keeps the globalId', () => {
    expect(parseZaloProfile(answer({ userId: UID, globalId: 'G1' }), UID)).toEqual({
      phone: null,
      globalId: 'G1',
      avatarUrl: null,
      displayName: null,
    });
  });

  it('falls back from displayName to zaloName and drops unusable names', () => {
    const name = (entry: Record<string, unknown>) =>
      parseZaloProfile(answer({ userId: UID, ...entry }), UID)?.displayName;
    expect(name({ zaloName: 'Tên Zalo' })).toBe('Tên Zalo');
    expect(name({ displayName: '  ', zaloName: 'Dự phòng' })).toBe('Dự phòng');
    expect(name({ displayName: '😀'.repeat(200) })).toBe('😀'.repeat(200));
    for (const value of ['', '   ', 'a\u0000b', 'x'.repeat(201), 12, {}, ['a']])
      expect(name({ displayName: value, zaloName: null })).toBeNull();
    const hostile = {
      userId: UID,
      phoneNumber: '84912345678',
      globalId: 'G1',
      get displayName(): unknown {
        throw new Error('secret name');
      },
      zaloName: null,
    };
    expect(parseZaloProfile(answer(hostile), UID)).toEqual({
      phone: '+84912345678',
      globalId: 'G1',
      avatarUrl: null,
      displayName: null,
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
    expect(parseZaloProfile(raw, UID)).toEqual({
      phone: '+84912345678',
      globalId: null,
      avatarUrl: null,
      displayName: null,
    });
  });

  it('keeps a 128-character globalId', () => {
    const globalId = 'a'.repeat(128);
    expect(parseZaloProfile(answer({ userId: UID, globalId }), UID)?.globalId).toBe(globalId);
  });

  it('reads a clean Zalo CDN avatar URL and drops everything else to null (S26-01)', () => {
    const good = 'https://s120-ava-talk.zadn.vn/a/b.jpg?x=1';
    const read = (avatar: unknown) =>
      parseZaloProfile(answer({ userId: UID, globalId: 'G1', avatar }), UID)?.avatarUrl;
    expect(read(`${good}#frag`)).toBe(good);
    for (const bad of ['http://s120-ava-talk.zadn.vn/a.jpg', 'https://evilzdn.vn/a.jpg', 12, {}])
      expect(read(bad)).toBeNull();
    expect(parseZaloProfile(answer({ userId: UID, globalId: 'G1' }), UID)?.avatarUrl).toBeNull();
  });
  it('keeps phone and globalId when only the avatar getter throws', () => {
    const entry = {
      userId: UID,
      phoneNumber: '84912345678',
      globalId: 'G1',
      get avatar(): unknown {
        throw new Error('https://s120-ava-talk.zadn.vn/secret');
      },
    };
    expect(parseZaloProfile(answer(entry), UID)).toEqual({
      phone: '+84912345678',
      globalId: 'G1',
      avatarUrl: null,
      displayName: null,
    });
  });

  it('gives no profile (so no avatar) when the answer has none for the uid', () => {
    expect(parseZaloProfile({ changed_profiles: {} }, UID)).toBeNull();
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

describe('parseZaloProfiles (S29-01)', () => {
  it('reads both maps, keyed by uid or uid_0, and leaves out who Zalo did not show', () => {
    const found = parseZaloProfiles(
      {
        changed_profiles: { a: { userId: 'a', displayName: 'An' } },
        unchanged_profiles: { b_0: { displayName: 'Bình' } },
      },
      ['a', 'b', 'c'],
    );
    expect(found?.map((f) => [f.uid, f.profile.displayName])).toEqual([
      ['a', 'An'],
      ['b', 'Bình'],
    ]);
  });
  it('is null for an answer that says nothing, so no uid is taken as missing', () => {
    expect(parseZaloProfiles({}, ['a'])).toBeNull();
    expect(parseZaloProfiles('x', ['a'])).toBeNull();
  });
});
