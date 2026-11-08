import type { ReactNode } from 'react';

export function PageHeading({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <header className="flex items-start justify-between gap-4 phone:flex-col">
      <div className="flex flex-col gap-2">
        {eyebrow ? (
          <p className="text-xs font-semibold tracking-widest text-brand uppercase">{eyebrow}</p>
        ) : null}
        <h1 className="text-3xl font-semibold text-ink phone:text-2xl">{title}</h1>
        {description ? <p className="text-sm text-ink-muted">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}
