import { describe, expect, it } from 'vitest';
import { TERMS, termsFor } from '../lib/terms';

describe('termsFor', () => {
  it('returns the official 2026-12-19 clauses with the spa name substituted', () => {
    const terms = termsFor('2026-12-19', 'Lavender Spa');
    expect(terms).not.toBeNull();
    expect(terms?.version).toBe('2026-12-19');
    expect(terms?.draft).toBe(false);
    expect(terms?.clauses).toHaveLength(18);
    const json = JSON.stringify(terms);
    expect(json).not.toContain('[Tên spa]');
    expect(json).toContain('Lavender Spa');
    expect(terms?.clauses[0]?.title).toBe('Chấp nhận điều khoản.');
    expect(terms?.clauses[17]?.title).toBe(
      'Thay đổi điều khoản, sở hữu trí tuệ và giải quyết tranh chấp.',
    );
    expect(TERMS['2026-12-19']?.draft).toBe(false);
  });

  it('keeps the legacy draft-1 terms readable', () => {
    const terms = termsFor('draft-1', 'Lavender Spa');
    expect(terms?.draft).toBe(true);
    expect(terms?.clauses).toHaveLength(9);
    expect(terms?.clauses[0]).toEqual({
      title: 'Ai xử lý dữ liệu.',
      body: 'Lavender Spa thu thập và quyết định việc dùng dữ liệu của bạn trên app này.',
    });
  });

  it.each([
    ['v9', 'x'],
    [null, 'x'],
  ])('returns null for unknown or missing version %j', (version, spaName) => {
    expect(termsFor(version, spaName)).toBeNull();
  });
});
