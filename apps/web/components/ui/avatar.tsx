'use client';

import type { LucideIcon } from 'lucide-react';
import { useState } from 'react';
import { cn } from '@/lib/utils';

export function avatarInitials(name: string): string {
  return name
    .normalize('NFC')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(-2)
    .map((word) => Array.from(word)[0])
    .join('')
    .toLocaleUpperCase('vi');
}

const tones = ['brand-soft', 'lilac', 'peach'] as const;
const backgrounds = { 'brand-soft': 'bg-brand-soft', lilac: 'bg-lilac', peach: 'bg-peach' };

export function avatarTone(name: string): (typeof tones)[number] {
  let hash = 0;
  for (const character of name.normalize('NFC'))
    hash = (hash * 31 + character.codePointAt(0)!) >>> 0;
  return tones[hash % tones.length]!;
}

export function Avatar({
  name,
  size = 'md',
  decorative = false,
  icon: Icon,
  src,
}: {
  name: string;
  size?: 'sm' | 'md' | 'lg';
  decorative?: boolean;
  icon?: LucideIcon;
  src?: string | null;
}) {
  const url = src?.trim() || null;
  const [failed, setFailed] = useState<string | null>(null);
  const showImage = url !== null && failed !== url;
  return (
    <span
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : name}
      aria-hidden={decorative || undefined}
      className={cn(
        'inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full border-2 border-surface-raised font-semibold text-brand-deep',
        size === 'lg'
          ? 'size-[58px] text-base'
          : size === 'sm'
            ? 'size-[34px] text-xs'
            : 'size-[42px] text-xs',
        backgrounds[avatarTone(name)],
      )}
    >
      {showImage ? (
        // Signed API URL, not optimizable by next/image.
        <img
          src={url}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
          onError={() => setFailed(url)}
          className="size-full object-cover"
        />
      ) : Icon ? (
        <Icon aria-hidden="true" className="size-[18px]" />
      ) : (
        avatarInitials(name)
      )}
    </span>
  );
}
