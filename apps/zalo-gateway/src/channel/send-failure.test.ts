import { describe, expect, it } from 'vitest';
import { classifySendFailure, VERIFIED_REFUSALS } from './send-failure.js';

describe('classifySendFailure', () => {
  it('has no verified refusal yet', () => {
    expect(VERIFIED_REFUSALS.size).toBe(0);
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
