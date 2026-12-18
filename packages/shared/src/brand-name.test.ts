import { describe, expect, it } from 'vitest';
import { brandDisplayName, brandInitial, brandShortName } from './brand-name.ts';

describe('brandDisplayName', () => {
  it('collapses whitespace and trims', () => {
    expect(brandDisplayName(' Spa\tHoa\n')).toBe('Spa Hoa');
  });
  it.each([['\u0000\u200b'], [''], ['   '], [42], [null], [undefined]])(
    'returns null for %j',
    (raw) => {
      expect(brandDisplayName(raw)).toBeNull();
    },
  );
  it('keeps markup characters for the render layer to escape', () => {
    expect(brandDisplayName('<A&B> "x"')).toBe('<A&B> "x"');
  });
  it('normalises to NFC', () => {
    expect(brandDisplayName('E\u0301')).toBe('\u00c9');
  });
  it('drops control and format characters inside the name', () => {
    expect(brandDisplayName('Sp\u200ba\u0007 Hoa')).toBe('Spa Hoa');
  });
});

describe('brandShortName', () => {
  it('keeps a short name', () => {
    expect(brandShortName('Spa Hoa')).toBe('Spa Hoa');
  });
  it('cuts at a word boundary', () => {
    expect(brandShortName('Thẩm mỹ viện Hoàng Gia')).toBe('Thẩm mỹ viện');
  });
  it('cuts a long first word at 12 graphemes', () => {
    expect(brandShortName('Supercalifragilistic')).toBe('Supercalifra');
  });
  it('counts graphemes, not code units', () => {
    const out = brandShortName('e\u0301'.repeat(13));
    expect(out).toBe('\u00e9'.repeat(12));
  });
  it('keeps exactly 12 graphemes', () => {
    expect(brandShortName('abcdefghijkl')).toBe('abcdefghijkl');
    expect(brandShortName('abcde fghijk')).toBe('abcde fghijk');
  });
  it('returns null when nothing is left', () => {
    expect(brandShortName('\u200b')).toBeNull();
  });
});

describe('brandInitial', () => {
  it.each([
    ['đẹp spa', 'Đ'],
    ['Ánh Dương', 'Á'],
    [' ơn', 'Ơ'],
    ['123 Spa', '1'],
    ['🌸 Hoa', 'H'],
    ['(Spa)', 'S'],
    ['ßeta', 'ß'],
    ['i', 'I'],
  ])('%j -> %j', (raw, expected) => {
    expect(brandInitial(raw)).toBe(expected);
  });
  it('returns null without a letter or digit', () => {
    expect(brandInitial('***')).toBeNull();
    expect(brandInitial('')).toBeNull();
  });
});
