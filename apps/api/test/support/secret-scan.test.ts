// S11-08b: table test of the secret scan helper. Pure; no database.
import { describe, expect, it } from 'vitest';
import { assertNoSecrets, phoneVariants } from './secret-scan.js';

describe('assertNoSecrets', () => {
  it('passes when no surface holds a secret and ignores undefined entries', () => {
    expect(() =>
      assertNoSecrets(
        { logs: 'all quiet', http: '{"status":"accepted"}' },
        {
          code: '482913',
          ticket: undefined,
        },
      ),
    ).not.toThrow();
  });

  it.each([
    ['an exact hit', 'code 482913 sent', '482913'],
    ['a hit inside JSON-escaped text', JSON.stringify({ m: 'x"482913"y' }), '482913'],
    ['a phone as +84', 'p=+84938000123', '+84938000123'],
    ['a phone as 84', 'p=84938000123', '84938000123'],
    ['a phone as 0', 'p=0938000123', '0938000123'],
    ['a spaced phone', 'call 0938 000 123 now', '0938000123'],
    ['a dashed phone', 'call 0938-000-123 now', '0938000123'],
  ])('throws on %s naming surface and label', (_name, text, secret) => {
    expect(() => assertNoSecrets({ logs: text }, { phone: secret })).toThrow(/logs × phone/);
  });

  it.each([
    ['an empty secret', ''],
    ['a 3-char secret', 'abc'],
    ['a whitespace secret', '     '],
  ])('rejects %s with a TypeError', (_name, secret) => {
    expect(() => assertNoSecrets({ logs: 'anything' }, { s: secret })).toThrow(TypeError);
    expect(() => assertNoSecrets({ logs: 'anything' }, { s: secret })).toThrow(
      'secret too short: s',
    );
  });

  it('never puts the secret value in the message', () => {
    const secret = 'Sup3r-Secret-Value';
    try {
      assertNoSecrets({ logs: `x ${secret} y` }, { pass: secret });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toContain('logs × pass');
      expect((error as Error).message).not.toContain(secret);
    }
  });

  it('lists every leaking surface', () => {
    expect(() =>
      assertNoSecrets({ a: 'has 482913', b: 'clean', c: 'also 482913' }, { code: '482913' }),
    ).toThrow(/a × code; c × code/);
  });

  it('is case-sensitive', () => {
    expect(() => assertNoSecrets({ logs: 'abcd-efgh' }, { t: 'AbCd-EfGh' })).not.toThrow();
    expect(() => assertNoSecrets({ logs: 'AbCd-EfGh' }, { t: 'AbCd-EfGh' })).toThrow();
  });
});

describe('phoneVariants', () => {
  it('gives the +84, 84 and national forms', () => {
    expect(phoneVariants('+84938000123')).toEqual(['+84938000123', '84938000123', '0938000123']);
  });
});
