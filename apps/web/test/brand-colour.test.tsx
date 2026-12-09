// @vitest-environment jsdom
import type { BrandColor } from '@spamkt/shared';
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useBrandColour } from '../lib/theme/brand-colour';

describe('tenant brand colour', () => {
  afterEach(() => {
    delete document.documentElement.dataset.brand;
  });

  it('sets data-brand while mounted and removes it on unmount', () => {
    const { rerender, unmount } = renderHook(({ brand }) => useBrandColour(brand), {
      initialProps: { brand: 'teal' as BrandColor | null },
    });
    expect(document.documentElement.dataset.brand).toBe('teal');
    rerender({ brand: 'blue' });
    expect(document.documentElement.dataset.brand).toBe('blue');
    rerender({ brand: null });
    expect(document.documentElement.dataset.brand).toBeUndefined();
    rerender({ brand: 'violet' });
    unmount();
    expect(document.documentElement.dataset.brand).toBeUndefined();
  });
});
