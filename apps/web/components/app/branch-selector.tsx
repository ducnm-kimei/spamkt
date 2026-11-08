'use client';
// Branch selector: a native <select>, so the keyboard and the phone's picker work as they should.
// Shown only when there is a choice (two or more branches).
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { cn } from '@/lib/utils';
import type { BranchChoice, BranchRef } from '@/lib/auth/branch-selection';

const ALL = '';

export function BranchSelector({
  branches,
  value,
  onChange,
  className,
}: Readonly<{
  className?: string;
  branches: readonly BranchRef[];
  value: BranchChoice;
  onChange: (choice: BranchChoice) => void;
}>) {
  const t = useTranslations('shell.branch');
  const id = useId();
  if (branches.length < 2) return null;
  return (
    <div className={cn('flex items-center gap-2', className)}>
      <label htmlFor={id} className="text-sm text-ink-muted">
        {t('label')}
      </label>
      <select
        id={id}
        value={value ?? ALL}
        onChange={(event) => onChange(event.target.value === ALL ? null : event.target.value)}
        className="h-11 max-w-48 rounded-md border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm"
      >
        <option value={ALL}>{t('all')}</option>
        {branches.map((branch) => (
          <option key={branch.id} value={branch.id}>
            {branch.name}
          </option>
        ))}
      </select>
    </div>
  );
}
