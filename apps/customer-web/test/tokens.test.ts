import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function stylesheet() {
  return readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8');
}

function palettes() {
  const roots = [...stylesheet().matchAll(/:root\s*\{([^}]+)\}/g)];
  expect(roots).toHaveLength(2);
  expect(stylesheet()).toMatch(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root/);
  return roots.map((root) =>
    Object.fromEntries(
      [...root[1]!.matchAll(/(--color-[\w-]+)\s*:\s*([^;]+);/g)].map((match) => [
        match[1]!,
        match[2]!.trim(),
      ]),
    ),
  );
}

function rgbChannels(color: string) {
  const match = /^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)$/.exec(color);
  expect(match).not.toBeNull();
  return match!.slice(1).map(Number);
}

function luminance(color: string) {
  const channels = rgbChannels(color).map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
}

function contrast(foreground: string, background: string) {
  const values = [luminance(foreground), luminance(background)];
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
}

describe('customer color tokens', () => {
  it('provides the same color roles in light and dark modes', () => {
    const [light, dark] = palettes();
    expect(Object.keys(light!).length).toBeGreaterThanOrEqual(14);
    expect(Object.keys(light!).sort()).toEqual(Object.keys(dark!).sort());
  });

  it.each(['light', 'dark'] as const)('meets normal-text WCAG AA in %s mode', (mode) => {
    const palette = palettes()[mode === 'light' ? 0 : 1]!;
    for (const [foreground, background] of [
      ['ink', 'surface'],
      ['ink', 'bg'],
      ['ink-muted', 'surface'],
      ['ink-muted', 'bg'],
      ['brand', 'surface'],
      ['on-brand', 'brand'],
    ]) {
      expect(
        contrast(palette[`--color-${foreground}`]!, palette[`--color-${background}`]!),
        `${mode}: ${foreground}/${background}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('uses an AA-safe muted ink instead of the original light sample', () => {
    const light = palettes()[0]!;
    expect(rgbChannels(light['--color-ink-muted']!)).not.toEqual([138, 118, 129]);
    expect(contrast(light['--color-ink-muted']!, light['--color-bg']!)).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps literal colors on color-token declaration lines', () => {
    const nonTokenLines = stylesheet()
      .split('\n')
      .filter((line) => !/^\s*--color-[\w-]+\s*:/.test(line));
    expect(nonTokenLines.join('\n')).not.toMatch(/#[\da-f]{3,8}\b|rgba?\s*\(|hsla?\s*\(/i);
  });
});

describe('customer app mobile layout', () => {
  it('keeps form controls at 16px on touch devices so iOS does not zoom on focus', () => {
    expect(stylesheet()).toMatch(
      /@media \(pointer: coarse\) \{\s*#noi-dung input:not\(\[type='checkbox'\]\):not\(\[type='radio'\]\),\s*#noi-dung textarea,\s*#noi-dung select \{\s*font-size: 16px;\s*\}\s*\}/,
    );
  });

  it('spaces the home shortcuts and stretches them across the row', () => {
    const css = stylesheet();
    expect(css).toMatch(/\.khach-home-top \{[^}]*gap: 12px;/);
    expect(css).toMatch(/\.khach-shortcuts \{[^}]*display: flex;[^}]*gap: 8px;/);
    expect(css).toMatch(/\.khach-shortcuts a,\s*\.khach-shortcuts button \{[^}]*flex: 1 1 0;/);
  });
});
