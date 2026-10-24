// Input (shadcn new-york source, adapted to the theme tokens). A native <input>, so labels
// (<label htmlFor>), autofill, the mobile keyboard (`type`, `inputMode`) and validation keep their
// browser behaviour. 16 px text on phones: iOS zooms into any smaller field on focus. An invalid
// field is marked with `aria-invalid` (announced by screen readers) and drawn with a thicker
// border; the message itself goes in text linked by `aria-describedby`.
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

export function Input({ className, type = 'text', ...props }: ComponentProps<'input'>) {
  return (
    <input
      data-slot="input"
      type={type}
      className={cn(
        'flex h-10 w-full min-w-0 rounded-md border border-line bg-surface-raised px-3 py-2',
        'text-base text-ink placeholder:text-ink-muted md:text-sm',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand',
        'disabled:cursor-not-allowed disabled:opacity-50',
        'aria-invalid:border-2 aria-invalid:border-ink',
        'file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-ink',
        className,
      )}
      {...props}
    />
  );
}
