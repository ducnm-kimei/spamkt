// Input (shadcn new-york source, hand-ported to the theme tokens; see lib/utils.ts). A native
// <input>, so labels (<label htmlFor>), autofill, the mobile keyboard (`type`, `inputMode`) and
// validation keep their browser behaviour. 16 px text unless the primary pointer is fine (mouse,
// trackpad): iOS zooms into any smaller field on focus, and width alone cannot tell (an iPhone in
// landscape is wider than md). An invalid field is marked with `aria-invalid` (announced by screen
// readers) and drawn with a thicker border; the message itself goes in text linked by
// `aria-describedby`.
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

export function Input({ className, type = 'text', ...props }: ComponentProps<'input'>) {
  return (
    <input
      data-slot="input"
      type={type}
      className={cn(
        'flex h-11 w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 py-2',
        'text-base text-ink placeholder:text-ink-muted pointer-fine:text-sm',
        'focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand',
        'disabled:cursor-not-allowed disabled:opacity-50',
        'aria-invalid:border-2 aria-invalid:border-danger',
        'file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-ink',
        className,
      )}
      {...props}
    />
  );
}
