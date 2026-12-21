'use client';

import { useState } from 'react';

export function CatalogThumb({ imageUrl }: Readonly<{ imageUrl: string | null }>) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!imageUrl || failed === imageUrl) {
    return (
      <span
        aria-hidden="true"
        className="block h-12 w-12 shrink-0 rounded-control border border-line bg-surface"
      />
    );
  }
  return (
    <img
      src={imageUrl}
      alt=""
      loading="lazy"
      width={48}
      height={48}
      className="h-12 w-12 shrink-0 rounded-control border border-line object-cover"
      onError={() => setFailed(imageUrl)}
    />
  );
}
