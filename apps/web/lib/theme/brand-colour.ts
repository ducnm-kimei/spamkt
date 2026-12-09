'use client';
import type { BrandColor } from '@spamkt/shared';
import { useEffect } from 'react';

// Marks <html> with the tenant's brand colour so app/globals.css swaps the brand tokens. Without a
// choice the attribute is absent and the default brand (pink) applies. Cleanup removes it when the
// signed-in shell unmounts, so the login pages keep the default.
export function useBrandColour(brand: BrandColor | null | undefined): void {
  useEffect(() => {
    if (!brand) return;
    const root = document.documentElement;
    root.dataset.brand = brand;
    return () => {
      delete root.dataset.brand;
    };
  }, [brand]);
}
