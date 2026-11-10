// S3-11e: only a lost race between overlapping merges answers 409 CUSTOMER_MERGED; every other
// database failure (a check violation included) stays a real error (invariant 8). No database.
import { describe, expect, it } from 'vitest';
import { isMergeRace } from '../../src/modules/customer/customer-merge.service.js';

const failure = (code: string, wrapped: boolean) =>
  wrapped ? Object.assign(new Error('query failed'), { cause: { code } }) : { code };

describe('isMergeRace', () => {
  it.each([
    ['40P01', false],
    ['40P01', true],
    ['40001', false],
    ['40001', true],
  ] as const)('treats SQLSTATE %s (wrapped: %s) as the other merge winning', (code, wrapped) => {
    expect(isMergeRace(failure(code, wrapped))).toBe(true);
  });
  it.each(['23514', '23505', '23503', '42501', '22P02', '57014', '08006'])(
    'keeps SQLSTATE %s a real failure',
    (code) => {
      expect(isMergeRace(failure(code, false))).toBe(false);
      expect(isMergeRace(failure(code, true))).toBe(false);
    },
  );
  it('keeps errors without SQLSTATE real failures', () => {
    for (const error of [new Error('boom'), undefined, null, { code: 'CUSTOMER_MERGED' }])
      expect(isMergeRace(error)).toBe(false);
  });
});
