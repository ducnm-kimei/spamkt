// Card (shadcn new-york source, hand-ported to the theme tokens; see lib/utils.ts). Plain <div>s
// with data-slot hooks. A card is a visual grouping, not a landmark: when a card needs a name for
// screen readers, render a heading inside CardTitle (`as`) and let the screen own the structure.
import type { ComponentProps, ElementType } from 'react';
import { cn } from '@/lib/utils';

export function Card({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="card"
      className={cn(
        'flex flex-col gap-4 rounded-card shadow-card border border-line bg-surface-raised py-5 phone:py-[18px] text-ink',
        className,
      )}
      {...props}
    />
  );
}

export function CardHeader({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-header"
      className={cn('flex flex-col gap-1 px-[22px] phone:px-[18px]', className)}
      {...props}
    />
  );
}

/** `as` picks the heading level that fits the page outline (default h2); the look stays the same. */
export function CardTitle({
  as: Tag = 'h2',
  className,
  ...props
}: ComponentProps<'h2'> & { as?: Extract<ElementType, 'h1' | 'h2' | 'h3' | 'h4'> }) {
  return (
    <Tag
      data-slot="card-title"
      className={cn('text-lg leading-tight font-semibold text-balance', className)}
      {...props}
    />
  );
}

export function CardDescription({ className, ...props }: ComponentProps<'p'>) {
  return (
    <p
      data-slot="card-description"
      className={cn('text-sm text-ink-muted', className)}
      {...props}
    />
  );
}

export function CardContent({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-content"
      className={cn('px-[22px] phone:px-[18px]', className)}
      {...props}
    />
  );
}

export function CardFooter({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-footer"
      className={cn('flex items-center gap-2 px-[22px] phone:px-[18px]', className)}
      {...props}
    />
  );
}
