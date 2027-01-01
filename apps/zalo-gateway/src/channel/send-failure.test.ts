import { describe, expect, it } from 'vitest';
import { classifySendFailure, VERIFIED_REFUSALS } from './send-failure.js';

describe('classifySendFailure', () => {
  it('refuses only the three known codes', () => {
    expect([...VERIFIED_REFUSALS]).toEqual([
      [126, 'invalid_recipient'],
      [119, 'blocked'],
      [122, 'blocked'],
    ]);
    expect(classifySendFailure(126)).toBe('invalid_recipient');
    expect(classifySendFailure(119)).toBe('blocked');
    expect(classifySendFailure(122)).toBe('blocked');
  });

  it.each([216, -3, undefined])('keeps code %s unknown with the real table', (code) => {
    expect(classifySendFailure(code)).toBe('unknown');
  });

  const table = new Map<number, 'blocked' | 'invalid_recipient'>([
    [216, 'blocked'],
    [9, 'invalid_recipient'],
  ]);

  it.each([
    [216, 'blocked'],
    [9, 'invalid_recipient'],
    [-3, 'unknown'],
    [undefined, 'unknown'],
  ] as const)('maps code %s through a given table to %s', (code, expected) => {
    expect(classifySendFailure(code, table)).toBe(expected);
  });
});
