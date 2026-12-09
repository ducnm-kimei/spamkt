import { CircleAlert, CircleCheck, Info, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

const tones = {
  info: { icon: Info, classes: 'border-brand/20 bg-brand-soft text-brand-deep' },
  success: { icon: CircleCheck, classes: 'border-success/20 bg-success-soft text-success' },
  warning: { icon: TriangleAlert, classes: 'border-warning/20 bg-warning-soft text-warning' },
  danger: { icon: CircleAlert, classes: 'border-danger/20 bg-danger-soft text-danger' },
};

export function Notice({
  tone = 'info',
  live = false,
  icon,
  children,
}: {
  tone?: keyof typeof tones;
  live?: boolean;
  /** Replaces the tone's icon (decorative either way); the role still follows tone and live. */
  icon?: LucideIcon;
  children: ReactNode;
}) {
  const { classes } = tones[tone];
  const Icon = icon ?? tones[tone].icon;
  return (
    <div
      role={live ? (tone === 'danger' ? 'alert' : 'status') : 'note'}
      className={cn('flex items-start gap-3 rounded-control border p-4 text-sm', classes)}
    >
      <Icon aria-hidden="true" className="size-5 shrink-0" />
      <div>{children}</div>
    </div>
  );
}
