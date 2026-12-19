import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8');
const block = (selector: string) => {
  const start = css.indexOf(`${selector} {`);
  expect(start, `Missing ${selector}`).toBeGreaterThanOrEqual(0);
  return css.slice(start + selector.length + 2, css.indexOf('}', start));
};
const declarations = (body: string) =>
  Object.fromEntries(
    [...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [
      name,
      value?.trim(),
    ]),
  );
const colours = (body: string) =>
  Object.fromEntries(
    Object.entries(declarations(body)).filter(([name]) => name.startsWith('--color-')),
  );

// Read values from CSS: tests must not become a second source of raw colours.
describe('semantic theme tokens', () => {
  it('overrides every light colour except overlay in both identical dark blocks', () => {
    const light = colours(block('@theme'));
    const automatic = colours(block(":root:not([data-theme='light'])"));
    const manual = colours(block(":root[data-theme='dark']"));
    expect(Object.keys(manual).sort()).toEqual(
      Object.keys(light)
        .filter((name) => name !== '--color-overlay')
        .sort(),
    );
    expect(automatic).toEqual(manual);
  });

  it.each([
    'brand-soft',
    'brand-deep',
    'success',
    'success-soft',
    'warning',
    'warning-soft',
    'danger',
    'danger-soft',
    'lilac',
    'peach',
    'shadow',
    'overlay',
    'hero',
  ])('defines the demo colour %s', (name) => {
    expect(colours(block('@theme'))).toHaveProperty(`--color-${name}`);
  });

  it('defines display typography, component radii, shadows and the phone variant', () => {
    const tokens = declarations(block('@theme'));
    expect(tokens['--font-display']).toBe("Georgia, 'Times New Roman', serif");
    for (const [name, value] of Object.entries({
      card: 14,
      control: 9,
      badge: 6,
      dialog: 18,
      menu: 8,
    })) {
      expect(tokens[`--radius-${name}`]).toBe(`${value}px`);
    }
    for (const [name, value] of Object.entries({
      card: '0 3px 8px',
      dialog: '0 20px 80px',
      toast: '0 12px 50px',
    })) {
      expect(tokens[`--shadow-${name}`]).toBe(`${value} var(--color-shadow)`);
    }
    expect(css).toContain('@custom-variant phone (@media (max-width: 760px));');
    expect(tokens).not.toHaveProperty('--radius-md');
    expect(tokens).not.toHaveProperty('--radius-lg');
  });

  it('declares browser colour schemes and the future bottom bar offset', () => {
    expect(block(':root')).toMatch(/color-scheme:\s*light dark;/);
    expect(block(":root[data-theme='light']")).toMatch(/color-scheme:\s*light;/);
    expect(block(":root[data-theme='dark']")).toMatch(/color-scheme:\s*dark;/);
    expect(block(':root')).toContain('--app-bottom-offset: 0px;');
    expect(css).toMatch(
      /@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme='light'\]\)/,
    );
  });

  it('restores every light token within forced-light regions', () => {
    expect(colours(block('.theme-force-light'))).toEqual(colours(block('@theme')));
    expect(block('.theme-force-light')).toMatch(/color-scheme:\s*light;/);
  });

  it('disables animation and transitions for reduced motion', () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(css).toMatch(/animation:\s*none\s*!important/);
    expect(css).toMatch(/transition:\s*none\s*!important/);
  });

  it('keeps form controls at 16px on touch devices so iOS does not zoom on focus', () => {
    expect(css).toMatch(
      /@media \(pointer: coarse\) \{\s*body input:not\(\[type='checkbox'\]\):not\(\[type='radio'\]\),\s*body textarea,\s*body select \{\s*font-size: 16px;\s*\}\s*\}/,
    );
  });
});

describe('tenant brand colour overrides', () => {
  it('maps the brand tokens from the runtime --tenant-* variables in light and both dark blocks', () => {
    expect(css).toContain(':root[data-tenant-brand] {');
    expect(css).toContain(":root:not([data-theme='light'])[data-tenant-brand] {");
    expect(css).toContain(":root[data-theme='dark'][data-tenant-brand] {");
    expect(css).not.toMatch(/\[data-\w*brand=/);
    expect(block(':root[data-tenant-brand]')).toContain('--color-brand: var(--tenant-brand)');
    expect(block(":root[data-theme='dark'][data-tenant-brand]")).toContain(
      '--color-brand: var(--tenant-brand-dark)',
    );
  });
});
