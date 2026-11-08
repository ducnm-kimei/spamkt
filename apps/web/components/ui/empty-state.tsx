import { Flower2, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

export function EmptyState({
  title,
  description,
  actions,
  as: Heading = 'h2',
  icon: Icon = Flower2,
}: {
  title: string;
  description: string;
  actions?: ReactNode;
  as?: 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
  icon?: LucideIcon;
}) {
  return (
    <div className="flex flex-col items-center gap-3 px-5 py-12 text-center">
      <Icon aria-hidden="true" className="size-9 text-brand" />
      <Heading className="text-lg font-semibold text-ink">{title}</Heading>
      <p className="max-w-md text-sm text-ink-muted">{description}</p>
      {actions ? <div className="flex flex-wrap justify-center gap-2">{actions}</div> : null}
    </div>
  );
}
