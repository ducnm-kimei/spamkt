import { describe, expect, it } from 'vitest';
import { TERMS, termsFor } from '../lib/terms';

describe('termsFor', () => {
  it('returns the nine draft-1 clauses with the spa name substituted', () => {
    const terms = termsFor('draft-1', 'Lavender Spa');
    expect(terms).not.toBeNull();
    expect(terms?.version).toBe('draft-1');
    expect(terms?.draft).toBe(true);
    expect(terms?.clauses).toHaveLength(9);
    const json = JSON.stringify(terms);
    expect(json).not.toContain('[Tên spa]');
    expect(json).toContain('Lavender Spa');
    expect(terms?.clauses[0]).toEqual({
      title: 'Ai xử lý dữ liệu.',
      body: 'Lavender Spa thu thập và quyết định việc dùng dữ liệu của bạn trên app này.',
    });
    expect(terms?.clauses[8]?.title).toBe('Trách nhiệm của bạn.');
    expect(TERMS['draft-1']?.draft).toBe(true);
  });

  it.each([
    ['v9', 'x'],
    [null, 'x'],
  ])('returns null for unknown or missing version %j', (version, spaName) => {
    expect(termsFor(version, spaName)).toBeNull();
  });
});
