'use client';
// Fixed-box images for the public showcase rows and the service detail cover. On load error the
// image is replaced by a same-sized aria-hidden gradient so the layout never shifts.
import { useState } from 'react';

export function RowThumb({ url, name }: Readonly<{ url: string; name: string }>) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return <div aria-hidden="true" className="khach-row-thumb khach-row-thumb-fallback" />;
  }
  return (
    <img
      alt={name}
      className="khach-row-thumb"
      decoding="async"
      height={59}
      loading="lazy"
      onError={() => setFailed(true)}
      src={url}
      width={88}
    />
  );
}

export function ServiceCover({ url, name }: Readonly<{ url: string; name: string }>) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return <div aria-hidden="true" className="khach-service-cover khach-package-fallback" />;
  }
  return (
    <img
      alt={name}
      className="khach-service-cover"
      decoding="async"
      height={439}
      onError={() => setFailed(true)}
      src={url}
      width={780}
    />
  );
}
