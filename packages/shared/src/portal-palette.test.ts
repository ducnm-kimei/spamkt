import { describe, expect, it } from 'vitest';
import { brandPalette, contrastRatio } from './index.ts';

const colours = ['#b6457f', '#000000', '#ffffff', '#ffff00', '#00ff00', '#123456', '#B6457F'];

describe('brandPalette', () => {
  it.each(colours)('returns accessible light and dark tones for %s', (hex) => {
    const palette = brandPalette(hex);

    expect(contrastRatio(palette.light.brand, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(palette.dark.brand, '#221820')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(palette.dark.brand, palette.dark.onBrand)).toBeGreaterThanOrEqual(4.5);

    for (const tones of [palette.light, palette.dark]) {
      for (const colour of Object.values(tones)) {
        expect(colour).toMatch(/^#[0-9a-f]{6}$/);
      }
    }
    expect(palette.themeColor).toMatch(/^#[0-9a-f]{6}$/);
  });

  it.each(['#12345', 'red', ''])('rejects invalid colour %j', (hex) => {
    expect(() => brandPalette(hex)).toThrow('invalid colour');
  });

  it.each(colours)('returns the same palette on repeated calls for %s', (hex) => {
    expect(brandPalette(hex)).toEqual(brandPalette(hex));
  });

  it('preserves the default brand without darkening', () => {
    expect(brandPalette('#b6457f').darkened).toBe(false);
  });
});
