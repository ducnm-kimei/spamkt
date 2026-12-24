'use client';
// Branch selector: a button that opens a listbox. Choosing, remembering and reconciling the
// branch stay with the caller; this only renders the choice and reports a pick.
import { Check, ChevronsUpDown } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'use-intl';
import { cn } from '@/lib/utils';
import type { BranchChoice, BranchRef } from '@/lib/auth/branch-selection';

const fold = (value: string) =>
  value.toLowerCase().replace(/đ/g, 'd').normalize('NFD').replace(/\p{M}/gu, '');

const optionClass =
  'flex min-h-11 w-full min-w-0 items-center gap-2 rounded-control px-3 text-left text-sm hover:bg-surface focus-visible:outline-2 focus-visible:outline-brand';

export function BranchSelector({
  branches,
  value,
  onChange,
  className,
  layout = 'popover',
}: Readonly<{
  branches: readonly BranchRef[];
  value: BranchChoice;
  onChange: (choice: BranchChoice) => void;
  className?: string;
  layout?: 'popover' | 'inline';
}>) {
  const t = useTranslations('shell.branch');
  const pathname = usePathname();
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [expandedPath, setExpandedPath] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const open = expandedPath === pathname;

  const close = () => {
    setExpandedPath(null);
    setQuery('');
  };

  useEffect(() => {
    setExpandedPath(null);
    setQuery('');
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setExpandedPath(null);
        setQuery('');
      }
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (!panel) return;
    const target =
      panel.querySelector<HTMLElement>('input[type="search"]') ??
      panel.querySelector<HTMLElement>('[role="option"][aria-selected="true"]') ??
      panel.querySelector<HTMLElement>('[role="option"]');
    target?.focus();
  }, [open]);

  if (branches.length === 0) return null;
  if (branches.length === 1) {
    const only = branches[0]!;
    return (
      <p title={only.name} className={cn('truncate text-sm text-ink-muted', className)}>
        {only.name}
      </p>
    );
  }

  const selectedName = branches.find((branch) => branch.id === value)?.name ?? t('all');
  const trimmed = query.trim();
  const needle = fold(trimmed);
  const showAll = trimmed === '';
  const visibleBranches = branches.filter((branch) => fold(branch.name).includes(needle));
  const hasSearch = branches.length >= 8;

  const pick = (choice: BranchChoice) => {
    onChange(choice);
    close();
    triggerRef.current?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!open) {
      if (event.key === 'ArrowDown' && event.target === triggerRef.current) {
        event.preventDefault();
        setExpandedPath(pathname);
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      triggerRef.current?.focus();
      return;
    }
    if (event.key === 'Tab') {
      close();
      return;
    }
    if (event.key === 'Enter') {
      const target = event.target;
      if (target instanceof HTMLButtonElement && target.getAttribute('role') === 'option') {
        event.preventDefault();
        target.click();
      }
      return;
    }
    if ((event.key === 'Home' || event.key === 'End') && event.target instanceof HTMLInputElement) {
      return;
    }
    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    const panel = panelRef.current;
    if (!panel) return;
    const focusables = Array.from(panel.querySelectorAll<HTMLElement>('input, [role="option"]'));
    if (focusables.length === 0) return;
    event.preventDefault();
    const current = focusables.indexOf(document.activeElement as HTMLElement);
    let next: number;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = focusables.length - 1;
    else if (event.key === 'ArrowDown') {
      next = current < 0 ? 0 : (current + 1) % focusables.length;
    } else {
      next =
        current < 0 ? focusables.length - 1 : (current - 1 + focusables.length) % focusables.length;
    }
    focusables[next]?.focus();
  };

  return (
    <div ref={rootRef} className={cn('relative min-w-0', className)} onKeyDown={handleKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        aria-label={t('current', { name: selectedName })}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => (open ? close() : setExpandedPath(pathname))}
        className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-control border border-line bg-surface px-3 text-left text-base text-ink hover:bg-brand-soft focus-visible:outline-2 focus-visible:outline-brand pointer-fine:text-sm"
      >
        <span className="min-w-0 flex-1 truncate" title={selectedName}>
          {selectedName}
        </span>
        <ChevronsUpDown aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />
      </button>
      {open ? (
        <div
          ref={panelRef}
          id={panelId}
          className={cn(
            'rounded-card border border-line bg-surface-raised p-1 shadow-lg',
            layout === 'popover' ? 'absolute inset-x-0 top-full z-40 mt-1' : 'mt-2',
          )}
        >
          {hasSearch ? (
            <input
              type="search"
              aria-label={t('search')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="mb-1 h-10 w-full rounded-control border border-line bg-surface px-3 text-base text-ink focus-visible:outline-2 focus-visible:outline-brand pointer-fine:text-sm"
            />
          ) : null}
          <div role="listbox" aria-label={t('label')} className="max-h-72 overflow-y-auto">
            {showAll ? (
              <button
                type="button"
                role="option"
                aria-selected={value === null}
                onClick={() => pick(null)}
                className={optionClass}
              >
                <span className="min-w-0 flex-1 truncate" title={t('all')}>
                  {t('all')}
                </span>
                {value === null ? (
                  <Check aria-hidden="true" className="size-4 shrink-0 text-brand" />
                ) : null}
              </button>
            ) : null}
            {visibleBranches.map((branch) => {
              const selected = branch.id === value;
              return (
                <button
                  key={branch.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onClick={() => pick(branch.id)}
                  className={optionClass}
                >
                  <span className="min-w-0 flex-1 truncate" title={branch.name}>
                    {branch.name}
                  </span>
                  {selected ? (
                    <Check aria-hidden="true" className="size-4 shrink-0 text-brand" />
                  ) : null}
                </button>
              );
            })}
          </div>
          {visibleBranches.length === 0 && !showAll ? (
            <p role="status" className="px-3 py-2 text-sm text-ink-muted">
              {t('noMatch')}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
