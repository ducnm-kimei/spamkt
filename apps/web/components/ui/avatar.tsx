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
}: {
  name: string;
  size?: 'sm' | 'md';
  decorative?: boolean;
}) {
  return (
    <span
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : name}
      aria-hidden={decorative || undefined}
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-full border-2 border-surface-raised text-xs font-semibold text-brand-deep',
        size === 'sm' ? 'size-[34px]' : 'size-[42px]',
        backgrounds[avatarTone(name)],
      )}
    >
      {avatarInitials(name)}
    </span>
  );
}
