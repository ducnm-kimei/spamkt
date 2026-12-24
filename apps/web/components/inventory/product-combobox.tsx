'use client';

import { Search } from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

export type ComboboxOption = { id: string; label: string; meta?: string };

export type ProductComboboxProps = {
  id: string;
  label: string;
  selected: { id: string; label: string } | null;
  onSelect: (id: string | null) => void;
  options: ComboboxOption[];
  query: string;
  onQueryChange: (query: string) => void;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  emptyText: string;
  placeholder?: string;
  disabled?: boolean;
  disabledHint?: string;
  busy?: boolean;
  invalid?: boolean;
  describedBy?: string;
  inputLabel?: string;
  clearable?: boolean;
  footer?: ReactNode;
  onFocus?: () => void;
};

export function ProductCombobox({
  id,
  label,
  selected,
  onSelect,
  options,
  query,
  onQueryChange,
  isLoading,
  isError,
  onRetry,
  emptyText,
  placeholder,
  disabled = false,
  disabledHint,
  busy = false,
  invalid,
  describedBy,
  inputLabel,
  clearable = true,
  footer,
  onFocus,
}: Readonly<ProductComboboxProps>) {
  const t = useTranslations('inventory.stock.combobox');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const listboxId = `${id}-listbox`;
  const activeOption = open && activeIndex >= 0 ? options[activeIndex] : undefined;
  const displayValue = open ? query : (selected?.label ?? '');
  const showClear = selected !== null && clearable && !disabled;
  const hintId = disabled && disabledHint ? `${id}-hint` : undefined;
  const describedByIds = [describedBy, hintId].filter(Boolean).join(' ');

  const close = () => {
    setOpen(false);
    setActiveIndex(-1);
    onQueryChange('');
  };

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (wrapperRef.current?.contains(event.target as Node)) return;
      setOpen(false);
      setActiveIndex(-1);
      onQueryChange('');
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [open, onQueryChange]);

  const selectOption = (option: ComboboxOption) => {
    onSelect(option.id);
    close();
  };

  const moveActive = (delta: 1 | -1) => {
    if (disabled) return;
    setOpen(true);
    setActiveIndex((current) => {
      if (options.length === 0) return -1;
      if (!open) return delta > 0 ? 0 : options.length - 1;
      if (current < 0) return delta > 0 ? 0 : options.length - 1;
      return Math.min(Math.max(current + delta, 0), options.length - 1);
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveActive(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveActive(-1);
      return;
    }
    if (event.key === 'Enter') {
      if (open && activeOption) {
        event.preventDefault();
        selectOption(activeOption);
      }
      return;
    }
    if (event.key === 'Escape') {
      if (open) {
        event.preventDefault();
        close();
      }
      return;
    }
    if (event.key === 'Tab' && open) {
      close();
    }
  };

  const clear = () => {
    onSelect(null);
    onQueryChange('');
    setActiveIndex(-1);
    document.getElementById(id)?.focus();
  };

  return (
    <div ref={wrapperRef} className="flex min-w-0 flex-1 flex-col gap-1.5">
      {inputLabel === undefined ? (
        <label htmlFor={id} className="text-sm font-medium">
          {label}
        </label>
      ) : null}
      <div className="relative min-w-0">
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-muted"
        />
        <Input
          id={id}
          role="combobox"
          type="text"
          autoComplete="off"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-activedescendant={activeOption ? `${id}-opt-${activeOption.id}` : undefined}
          aria-invalid={invalid}
          aria-describedby={describedByIds || undefined}
          aria-busy={busy}
          aria-label={inputLabel}
          placeholder={placeholder}
          value={displayValue}
          disabled={disabled}
          className="h-11 pr-11 pl-9"
          onFocus={() => {
            if (disabled) return;
            setOpen(true);
            onFocus?.();
          }}
          onClick={() => {
            if (!disabled) setOpen(true);
          }}
          onChange={(event) => {
            if (disabled) return;
            setOpen(true);
            onQueryChange(event.target.value);
          }}
          onKeyDown={handleKeyDown}
        />
        {showClear ? (
          <button
            type="button"
            aria-label={t('clear')}
            className="absolute top-0 right-0 inline-flex min-h-11 min-w-11 items-center justify-center rounded-control text-lg text-ink-muted hover:text-ink focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand"
            onClick={clear}
          >
            <span aria-hidden="true">×</span>
          </button>
        ) : null}
        {open ? (
          <ul
            id={listboxId}
            role="listbox"
            aria-label={label}
            className="absolute z-20 mt-1 max-h-60 w-full overflow-auto rounded-control border border-line bg-surface-raised p-1 shadow-dialog"
          >
            {isLoading ? (
              <li role="presentation" className="px-2 py-2 text-sm text-ink-muted">
                {t('loading')}
              </li>
            ) : isError ? (
              <li role="presentation" className="flex flex-col items-start gap-2 px-2 py-2 text-sm">
                <p role="alert" className="text-danger">
                  {t('error')}
                </p>
                <Button type="button" variant="outline" size="sm" onClick={onRetry}>
                  {t('retry')}
                </Button>
              </li>
            ) : options.length === 0 ? (
              <li role="presentation" className="px-2 py-2 text-sm text-ink-muted">
                {emptyText}
              </li>
            ) : (
              options.map((option, index) => (
                <li
                  key={option.id}
                  id={`${id}-opt-${option.id}`}
                  role="option"
                  aria-selected={selected?.id === option.id}
                  className={cn(
                    'flex min-h-11 cursor-pointer flex-col justify-center rounded-control px-2 py-2 text-sm',
                    activeIndex === index ? 'bg-surface' : '',
                  )}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectOption(option)}
                >
                  <span className="truncate">{option.label}</span>
                  {option.meta ? (
                    <span className="truncate text-xs text-ink-muted">{option.meta}</span>
                  ) : null}
                </li>
              ))
            )}
            {footer ? (
              <li role="presentation" className="flex flex-col gap-1 p-1">
                {footer}
              </li>
            ) : null}
          </ul>
        ) : null}
      </div>
      {hintId ? (
        <p id={hintId} className="text-xs text-ink-muted">
          {disabledHint}
        </p>
      ) : null}
      {open && !isLoading && !isError && options.length > 0 ? (
        <div role="status" aria-live="polite" className="sr-only">
          {t('resultCount', { count: options.length })}
        </div>
      ) : null}
    </div>
  );
}
