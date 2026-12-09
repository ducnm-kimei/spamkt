import type { ReactNode } from 'react';

export function SetupStep({
  number,
  title,
  description,
  id,
  children,
}: Readonly<{
  number: number;
  title: string;
  description: string;
  id: string;
  children: ReactNode;
}>) {
  return (
    <section
      id={id}
      aria-labelledby={`${id}-title`}
      tabIndex={-1}
      className="flex min-w-0 flex-col gap-4 scroll-mt-24 phone:scroll-mt-[calc(80px+env(safe-area-inset-top))]"
    >
      <header className="flex min-w-0 flex-col gap-2">
        <h2
          id={`${id}-title`}
          className="flex min-w-0 items-center gap-3 text-lg font-semibold text-ink"
        >
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-full bg-brand text-sm text-brand-ink"
          >
            {number}
          </span>{' '}
          <span className="min-w-0 break-words">{title}</span>
        </h2>
        <p className="text-sm text-ink-muted">{description}</p>
      </header>
      {children}
    </section>
  );
}
