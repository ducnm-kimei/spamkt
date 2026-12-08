import { contrastRatio, darkenForWhiteText } from './portal.ts';

export const PORTAL_DEFAULT_BRAND = '#b6457f';
const WHITE = '#ffffff';
const BLACK = '#000000';
const DARK_SURFACE = '#221820';
const DARK_ON_BRAND = '#2a0f1e';

function mix(a: string, b: string, t: number): string {
  return `#${[1, 3, 5]
    .map((start) => {
      const x = Number.parseInt(a.slice(start, start + 2), 16);
      const y = Number.parseInt(b.slice(start, start + 2), 16);
      return Math.round(x * (1 - t) + y * t)
        .toString(16)
        .padStart(2, '0');
    })
    .join('')}`;
}

export interface BrandTones {
  brand: string;
  deep: string;
  soft: string;
  softer: string;
  onBrand: string;
}

export interface BrandPalette {
  light: BrandTones;
  dark: BrandTones;
  themeColor: string;
  darkened: boolean;
}

export function brandPalette(hex: string): BrandPalette {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) throw new Error('invalid colour');
  const { color, darkened } = darkenForWhiteText(hex.toLowerCase());
  const light: BrandTones = {
    brand: color,
    deep: mix(color, BLACK, 0.35),
    soft: mix(color, WHITE, 0.92),
    softer: mix(color, WHITE, 0.86),
    onBrand: WHITE,
  };
  let brandDark = color;
  const accessible = () =>
    contrastRatio(brandDark, DARK_SURFACE) >= 4.5 && contrastRatio(brandDark, DARK_ON_BRAND) >= 4.5;
  for (let step = 0; step < 40 && !accessible(); step += 1) brandDark = mix(brandDark, WHITE, 0.04);
  if (!accessible()) brandDark = WHITE;
  return {
    light,
    dark: {
      brand: brandDark,
      deep: mix(brandDark, WHITE, 0.55),
      soft: mix(color, DARK_SURFACE, 0.82),
      softer: mix(color, DARK_SURFACE, 0.74),
      onBrand: DARK_ON_BRAND,
    },
    themeColor: light.deep,
    darkened,
  };
}
