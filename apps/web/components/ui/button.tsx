// Button (shadcn new-york source, hand-ported to the theme tokens; see lib/utils.ts). Light and
// dark come from the tokens themselves and `make web-check` holds.
//
// - A native <button> by default, type="button" unless a type is given (also when a wrapper
//   forwards `type={undefined}`), so it never submits a form by accident.
// - `asChild` renders the single child instead (a Next <Link>) with the same styles.
// - Focus: a visible brand outline on keyboard focus only.
// - Disabled, two ways. `disabled` on a native button: out of the tab order. `aria-disabled`
//   (e.g. while an action runs): stays focusable so focus does not jump to <body>, but click,
//   Enter, Space and form submission do nothing. With `asChild` either one marks the child
//   aria-disabled, takes it out of the tab order and cancels its click (no navigation).
// - No destructive variant in this phase.
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps, MouseEvent } from 'react';
import { cn } from '@/lib/utils';

export const buttonVariants = cva(
  [
    'inline-flex shrink-0 items-center justify-center gap-2 rounded-control text-sm font-semibold',
    'whitespace-nowrap transition-colors select-none active:translate-y-px',
    'focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand',
    // One look for both disabled states.
    'disabled:cursor-not-allowed disabled:opacity-50',
    'aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
    "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  ],
  {
    variants: {
      variant: {
        default: 'bg-brand text-brand-ink hover:bg-brand/90',
        outline: 'border border-line bg-surface-raised text-ink hover:bg-surface',
        secondary: 'border border-line bg-surface-raised text-ink hover:bg-surface',
        ghost: 'text-ink-muted hover:bg-brand-soft hover:text-brand',
        link: 'text-brand underline-offset-4 hover:underline',
      },
      size: {
        // 44 px touch targets; compact controls also expand on phones.
        default: 'h-11 px-4 py-2',
        sm: 'h-9 phone:h-11 px-3',
        lg: 'h-12 px-6 text-base',
        icon: 'size-11',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
);

export type ButtonSize = NonNullable<VariantProps<typeof buttonVariants>['size']>;

type Named = { 'aria-label': string } | { 'aria-labelledby': string };

/**
 * A native button that may be icon-only must be named (DoD §7), so a `size` that can be 'icon'
 * (the literal, or a forwarded ButtonSize) requires aria-label or aria-labelledby. With asChild the
 * child carries its own name (`<Link aria-label>`), so any size is accepted.
 */
type SizeAndName =
  | { asChild?: false; size?: Exclude<ButtonSize, 'icon'> }
  | ({ asChild?: false; size: ButtonSize } & Named)
  | { asChild: true; size?: ButtonSize };

export type ButtonProps = Omit<ComponentProps<'button'>, 'aria-label' | 'aria-labelledby'> &
  Pick<ComponentProps<'button'>, 'aria-label' | 'aria-labelledby'> &
  Pick<VariantProps<typeof buttonVariants>, 'variant'> &
  SizeAndName;

export function Button({
  className,
  variant,
  size,
  asChild = false,
  type,
  disabled,
  onClick,
  ...props
}: ButtonProps) {
  const ariaDisabled = props['aria-disabled'] === true || props['aria-disabled'] === 'true';
  const inert = ariaDisabled || (asChild && disabled === true);
  // preventDefault on the click also cancels a submit button's form submission, including the
  // implicit one (Enter in a field), which the browser performs as a click on that button.
  const click = (event: MouseEvent<HTMLButtonElement>) => {
    if (inert) event.preventDefault();
    else onClick?.(event);
  };
  const classes = cn(buttonVariants({ variant, size, className }));
  if (asChild) {
    return (
      <Slot
        data-slot="button"
        className={classes}
        {...props}
        aria-disabled={inert || undefined}
        tabIndex={inert ? -1 : props.tabIndex}
        onClick={click}
      />
    );
  }
  return (
    <button
      data-slot="button"
      className={classes}
      {...props}
      type={type ?? 'button'}
      disabled={disabled}
      onClick={click}
    />
  );
}
