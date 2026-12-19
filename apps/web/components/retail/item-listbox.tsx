'use client';
// S25-05e: keyboard-first search + listbox shared by the retail product and service browsers.
// The search input owns focus; arrow keys move aria-activedescendant over enabled options,
// Enter picks the highlighted (or first enabled) item and clears the search.
import { Plus } from 'lucide-react';
import {
  useCallback,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { useTranslations } from 'use-intl';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

export interface ListItem {
  id: string;
  label: string;
  detail: string | null;
  hint: string | null;
  disabled: boolean;
}

const optionId = (listId: string, index: number) => `${listId}-option-${index}`;

export function ItemListbox({
  searchLabel,
  searchPlaceholder,
  value,
  onValueChange,
  items,
  onPick,
  emptyText,
  busy = false,
  busyText,
  inputRef,
  children,
}: Readonly<{
  searchLabel: string;
  searchPlaceholder: string;
  value: string;
  onValueChange: (value: string) => void;
  items: readonly ListItem[];
  onPick: (id: string) => void;
  emptyText: string;
  /** Results are not settled for the current text: keys and clicks pick nothing. */
  busy?: boolean;
  busyText?: string;
  inputRef?: Ref<HTMLInputElement>;
  children?: ReactNode;
}>) {
  const t = useTranslations('retail.catalog');
  const listId = useId();
  const inputId = useId();
  const [activeIndex, setActiveIndex] = useState(0);
  const localRef = useRef<HTMLInputElement | null>(null);

  const setInput = useCallback(
    (node: HTMLInputElement | null) => {
      localRef.current = node;
      if (typeof inputRef === 'function') inputRef(node);
      else if (inputRef) (inputRef as { current: HTMLInputElement | null }).current = node;
    },
    [inputRef],
  );

  const current = activeIndex >= 0 && activeIndex < items.length ? activeIndex : 0;
  const enabledIndexes: number[] = [];
  for (let index = 0; index < items.length; index += 1) {
    if (!items[index]!.disabled) enabledIndexes.push(index);
  }

  const pick = (id: string) => {
    if (busy) return;
    onPick(id);
    onValueChange('');
    setActiveIndex(0);
    localRef.current?.focus();
  };

  const handleChange = (next: string) => {
    onValueChange(next);
    setActiveIndex(0);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      onValueChange('');
      setActiveIndex(0);
      localRef.current?.focus();
      return;
    }
    if (busy || enabledIndexes.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = enabledIndexes.find((index) => index > current);
      setActiveIndex(next ?? enabledIndexes[0]!);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      const previous = [...enabledIndexes].reverse().find((index) => index < current);
      setActiveIndex(previous ?? enabledIndexes[enabledIndexes.length - 1]!);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const target = items[current]?.disabled ? enabledIndexes[0]! : current;
      pick(items[target]!.id);
    }
  };

  const statusText = busy
    ? (busyText ?? emptyText)
    : items.length > 0
      ? t('count', { count: items.length })
      : emptyText;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <label htmlFor={inputId} className="text-sm font-medium text-ink">
          {searchLabel}
        </label>
        <Input
          ref={setInput}
          id={inputId}
          role="combobox"
          aria-expanded={!busy}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-activedescendant={
            !busy && items.length > 0 && items[current] ? optionId(listId, current) : undefined
          }
          autoComplete="off"
          placeholder={searchPlaceholder}
          value={value}
          onChange={(event) => handleChange(event.target.value)}
          onKeyDown={onKeyDown}
        />
      </div>
      <p
        role="status"
        aria-live="polite"
        className={cn(!busy && items.length > 0 ? 'sr-only' : 'text-sm text-ink-muted')}
      >
        {statusText}
      </p>
      <ul
        id={listId}
        role="listbox"
        aria-label={searchLabel}
        className="grid list-none grid-cols-1 gap-2 p-0 md:grid-cols-2"
      >
        {items.map((item, index) => {
          const active = index === current;
          const optionLabel = t('add', { name: item.label });
          return (
            <li
              key={item.id}
              id={optionId(listId, index)}
              role="option"
              aria-selected={active}
              aria-disabled={item.disabled || undefined}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (busy || item.disabled) return;
                pick(item.id);
              }}
              className={cn(
                'flex min-h-14 cursor-pointer items-stretch justify-between gap-3 rounded-control border border-line bg-surface-raised text-sm text-ink transition-colors',
                active && 'border-brand bg-brand-soft',
                item.disabled && 'cursor-not-allowed opacity-60',
              )}
            >
              <div className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 px-3 py-2">
                <span className="truncate font-semibold">{item.label}</span>
                {item.detail ? <span className="text-ink-muted">{item.detail}</span> : null}
                {item.hint ? (
                  <span
                    className={cn('text-xs', item.disabled ? 'text-warning' : 'text-ink-muted')}
                  >
                    {item.hint}
                  </span>
                ) : null}
              </div>
              <span
                aria-hidden="true"
                title={optionLabel}
                className={cn(
                  'flex min-h-14 min-w-11 shrink-0 items-center justify-center rounded-r-control',
                  item.disabled ? 'text-ink-muted' : 'text-brand',
                )}
              >
                <Plus aria-hidden="true" className="size-5" />
              </span>
            </li>
          );
        })}
      </ul>
      {children ? <div className="flex flex-col gap-3">{children}</div> : null}
    </div>
  );
}
