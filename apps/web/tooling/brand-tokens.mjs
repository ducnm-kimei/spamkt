// Colour tokens of app/globals.css as sRGB, for the places that cannot use CSS variables: the web
// manifest, <meta name="theme-color"> and the PWA icons. Used only at generation time by
// tooling/generate-pwa-assets.mjs, which commits the results (lib/generated/brand-colors.ts, icons);
// the app never reads or parses the stylesheet at runtime. Dark values come from the explicit
// :root[data-theme='dark'] block, independently of the system media query.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOKEN_FILE } from './check-tokens.mjs';

/** The theme file as text: the only place colour values are written (make web-check). */
export function readTokenCss() {
  return readFileSync(join(fileURLToPath(new URL('..', import.meta.url)), TOKEN_FILE), 'utf8');
}

/**
 * Body of the first `<opener> { ... }` block in `css` (balanced braces), or undefined. Expects
 * comment-free CSS.
 * @param {string} css
 * @param {RegExp} opener
 * @returns {string | undefined}
 */
function cssBlock(css, opener) {
  const match = opener.exec(css);
  if (!match) return undefined;
  const start = match.index + match[0].length;
  let depth = 1;
  for (let i = start; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}' && --depth === 0) return css.slice(start, i);
  }
  return undefined;
}

// Light values live in Tailwind's `@theme` block (with or without a modifier such as `inline` or
// `static`), dark overrides in the explicit manual dark root. Each scheme is read from its own
// block, so the order of blocks in the file does not matter.
/** @type {Record<'light' | 'dark', (css: string) => string | undefined>} */
const SCHEME_BLOCKS = {
  light: (css) => cssBlock(css, /@theme(?:\s+[\w-]+)*\s*\{/),
  dark: (css) => cssBlock(css, /:root\[data-theme=['"]dark['"]\]\s*\{/),
};

// The OKLCH forms this converter understands: lightness as a percentage or a 0–1 number, a plain
// chroma and a hue with an optional `deg`. Anything else (alpha, `none`, percentage chroma, other
// colour functions) fails generation with a message instead of producing a wrong colour.
const OKLCH = /^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)(?:deg)?\s*\)$/;

/**
 * Returns the OKLCH token `--color-<name>` of the given scheme as sRGB bytes. Throws when the token
 * is not in the block of its scheme or has a form the converter does not support.
 * @param {string} css
 * @param {string} name
 * @param {'light' | 'dark'} scheme
 * @returns {[number, number, number]}
 */
export function tokenRgb(css, name, scheme) {
  // Comments could hold braces or a commented-out declaration; neither may affect the result.
  const block = SCHEME_BLOCKS[scheme](css.replace(/\/\*[\s\S]*?\*\//g, '')) ?? '';
  return tokenRgbFromBlock(block, name, `${scheme}`);
}

/**
 * Parses `--color-<name>` from a CSS block body and converts it to sRGB bytes.
 * @param {string} block
 * @param {string} name
 * @param {string} label used in error messages
 * @returns {[number, number, number]}
 */
function tokenRgbFromBlock(block, name, label) {
  const declared = new RegExp(String.raw`--color-${name}\s*:\s*([^;}]+)`).exec(block)?.[1]?.trim();
  if (declared === undefined) {
    throw new Error(`Colour token --color-${name} (${label}) not found in ${TOKEN_FILE}`);
  }
  const match = OKLCH.exec(declared);
  if (!match) {
    throw new Error(
      `Colour token --color-${name} (${label}) = "${declared}" is not supported by ` +
        'tooling/brand-tokens.mjs: write it as oklch(L% C H) without alpha or none, or extend the parser',
    );
  }
  const [lightness = NaN, chroma = NaN, hue = NaN] = [match[1], match[3], match[4]].map(Number);
  return oklchToSrgb(match[2] ? lightness / 100 : lightness, chroma, hue);
}

/**
 * The token as sRGB hex. Manifest and theme-color values are parsed by browsers and the Android
 * WebAPK minting service, which do not all understand OKLCH.
 * @param {string} css
 * @param {string} name
 * @param {'light' | 'dark'} scheme
 */
export function tokenHex(css, name, scheme) {
  return rgbHex(tokenRgb(css, name, scheme));
}

/** @param {[number, number, number]} rgb */
function rgbHex(rgb) {
  return `#${rgb.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Brand shade (`--color-brand`) of one tenant colour choice as sRGB hex, read from its own
 * `:root[data-brand='<brand>']` block (light) and `:root[data-theme='dark'][data-brand='<brand>']`
 * block (dark). Used at runtime for <meta name="theme-color"> by lib/theme/brand-colour.ts, so the values
 * are generated here and never parsed in the browser.
 * @param {string} css
 * @param {string} brand a data-brand value from BRAND_COLORS other than the default pink
 * @returns {{ light: string, dark: string }}
 */
export function brandShadeHex(css, brand) {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const escaped = brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const light = cssBlock(
    plain,
    new RegExp(String.raw`:root\[data-brand=['"]${escaped}['"]\]\s*\{`),
  );
  const dark = cssBlock(
    plain,
    new RegExp(String.raw`:root\[data-theme=['"]dark['"]\]\[data-brand=['"]${escaped}['"]\]\s*\{`),
  );
  if (light === undefined || dark === undefined) {
    throw new Error(`brand ${brand}: missing data-brand block in ${TOKEN_FILE}`);
  }
  return {
    light: rgbHex(tokenRgbFromBlock(light, 'brand', `${brand} (light)`)),
    dark: rgbHex(tokenRgbFromBlock(dark, 'brand', `${brand} (dark)`)),
  };
}

/**
 * OKLCH → gamma-encoded sRGB bytes (Björn Ottosson's OKLab matrices), clamped to the sRGB gamut.
 * @param {number} lightness
 * @param {number} chroma
 * @param {number} hueDegrees
 * @returns {[number, number, number]}
 */
function oklchToSrgb(lightness, chroma, hueDegrees) {
  const hue = (hueDegrees * Math.PI) / 180;
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  /** @param {number} value */
  const encode = (value) => {
    const x = Math.min(1, Math.max(0, value));
    return Math.round((x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055) * 255);
  };
  return [
    encode(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    encode(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    encode(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

// Tenant colour choices with their own token block in app/globals.css (pink is the default and
// needs none). Must match BRAND_COLORS in packages/shared; test/brand-colour.test.tsx checks it.
export const BRAND_CHOICES = ['teal', 'emerald', 'blue', 'violet', 'red', 'amber', 'slate'];
