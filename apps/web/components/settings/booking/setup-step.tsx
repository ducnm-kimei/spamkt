'use client';
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';

export function SetupStep({
  number,
  title,
  description,
  id,
  open,
  onToggle,
  status,
  children,
}: Readonly<{
  number: number;
  title: string;
  description: string;
  id: string;
  open: boolean;
  onToggle: () => void;
  status?: 'missing' | 'done' | null;
  children: ReactNode;
}>) {
  const t = useTranslations('settings.booking.stepStatus');
  return (
    <section
      id={id}
      aria-labelledby={`${id}-title`}
      tabIndex={-1}
      className="flex min-w-0 flex-col gap-4 scroll-mt-24 phone:scroll-mt-[calc(80px+env(safe-area-inset-top))]"
    >
      <header className="flex min-w-0 items-center gap-2">
        <h2 id={`${id}-title`} className="min-w-0 flex-1 text-lg font-semibold text-ink">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={`${id}-panel`}
            onClick={onToggle}
            className="flex min-h-11 w-full min-w-0 items-center gap-3 rounded-control text-left focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand"
          >
            <span
              aria-hidden="true"
              className="flex size-8 shrink-0 items-center justify-center rounded-full bg-brand text-sm text-brand-ink"
            >
              {number}
            </span>{' '}
            <span className="min-w-0 break-words">{title}</span>
            <span
              aria-hidden="true"
              data-chevron={open ? '▾' : '▸'}
              className="ml-auto shrink-0 before:content-[attr(data-chevron)]"
            />
          </button>
        </h2>
        {status ? (
          <Badge tone={status === 'done' ? 'success' : 'warning'}>{t(status)}</Badge>
        ) : null}
      </header>
      <div id={`${id}-panel`} hidden={!open} className="flex min-w-0 flex-col gap-4 pt-2">
        <p className="text-sm text-ink-muted">{description}</p>
        {children}
      </div>
    </section>
  );
}
