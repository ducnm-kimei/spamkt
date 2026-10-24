// Button (shadcn new-york source, adapted): only the semantic tokens of app/globals.css, so light
// and dark come from the tokens themselves and `make web-check` holds. A native <button> by default
// (type="button" unless set, so it never submits a form by accident); `asChild` renders the single
// child instead (a Next <Link>) with the same styles. Focus is a visible brand outline on keyboard
// focus only. Disabled works both ways: `disabled` (removed from the tab order) and
// `aria-disabled` (stays focusable, e.g. while an action runs, so focus does not jump to <body>).
// No destructive variant yet: the theme has no danger token.
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

export const buttonVariants = cva(
  [
    'inline-flex shrink-0 items-center justify-center gap-2 rounded-md text-sm font-medium',
    'whitespace-nowrap transition-colors select-none',
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand',
    'disabled:pointer-events-none disabled:opacity-50',
    'aria-disabled:cursor-not-allowed aria-disabled:opacity-60',
    "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  ],
  {
    variants: {
      variant: {
        default: 'bg-brand text-brand-ink hover:bg-brand/90',
        outline: 'border border-line bg-surface-raised text-ink hover:bg-surface',
        ghost: 'text-ink hover:bg-line/50',
        link: 'text-brand underline-offset-4 hover:underline',
      },
      size: {
        // 40 px tall by default: comfortable touch targets on the phone-first screens.
        default: 'h-10 px-4 py-2',
        sm: 'h-9 px-3',
        lg: 'h-11 px-6 text-base',
        icon: 'size-10',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
);

type Size = NonNullable<VariantProps<typeof buttonVariants>['size']>;

/** An icon-only button has no text, so it must be named (DoD §7): the type requires a label. */
type SizeAndLabel =
  | { size?: Exclude<Size, 'icon'> }
  | { size: 'icon'; 'aria-label': string }
  | { size: 'icon'; 'aria-labelledby': string };

export type ButtonProps = Omit<ComponentProps<'button'>, 'aria-label' | 'aria-labelledby'> &
  Pick<ComponentProps<'button'>, 'aria-label' | 'aria-labelledby'> &
  Pick<VariantProps<typeof buttonVariants>, 'variant'> &
  SizeAndLabel & { asChild?: boolean };

export function Button({ className, variant, size, asChild = false, ...props }: ButtonProps) {
  const Comp = asChild ? Slot : 'button';
  return (
    <Comp
      data-slot="button"
      type={asChild ? undefined : 'button'}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}
