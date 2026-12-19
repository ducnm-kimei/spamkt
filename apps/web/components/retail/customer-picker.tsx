'use client';
// S25-05; Q-90 (a); invariants 2, 7: the retail customer picker. Search goes to the server
// (GET /customers), which scopes rows and returns phones already masked; the picker only shows
// and hands over that masked phone. Quick add creates a real profile and hands over phone: null.
import { CUSTOMER_SEARCH_MAX, CUSTOMER_SEARCH_MIN, type CustomerListItem } from '@spamkt/shared';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type Ref,
} from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { customerLabel } from '@/lib/appointments/customer-label';
import { useCustomerList } from '@/lib/customers/queries';
import { useDebounced } from '@/lib/retail/use-debounced';
import { cn } from '@/lib/utils';
import { QuickAddCustomer } from './quick-add-customer';

export interface PickedCustomer {
  id: string;
  name: string | null;
  /** The masked phone returned by the customer list; never a full number. */
  phone: string | null;
}

const SEARCH_DEBOUNCE_MS = 300;
const NO_ITEMS: CustomerListItem[] = [];

const codePoints = (text: string) => Array.from(text).length;
const optionId = (listId: string, index: number) => `${listId}-option-${index}`;

export function CustomerPicker({
  value,
  onChange,
  canQuickAdd,
  disabled = false,
  inputRef,
}: Readonly<{
  value: PickedCustomer | null;
  onChange: (c: PickedCustomer | null) => void;
  canQuickAdd: boolean;
  disabled?: boolean;
  inputRef?: Ref<HTMLInputElement>;
}>) {
  const t = useTranslations('retail.customer');
  const listId = useId();
  const inputId = useId();
  const [search, setSearch] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const [quickOpen, setQuickOpen] = useState(false);
  const [duplicatePhone, setDuplicatePhone] = useState<string | null>(null);
  const [focusOnSearch, setFocusOnSearch] = useState(false);
  const localInputRef = useRef<HTMLInputElement | null>(null);
  const itemsRef = useRef<CustomerListItem[]>([]);

  const trimmed = search.trim();
  const q = useDebounced(trimmed, SEARCH_DEBOUNCE_MS);
  const trimmedLength = codePoints(trimmed);
  const qLength = codePoints(q);
  const belowMin = trimmedLength < CUSTOMER_SEARCH_MIN;
  const listReady =
    trimmedLength >= CUSTOMER_SEARCH_MIN &&
    qLength >= CUSTOMER_SEARCH_MIN &&
    qLength <= CUSTOMER_SEARCH_MAX;
  const isDuplicateLookup = duplicatePhone !== null && q === duplicatePhone;
  // The debounced query lags behind what the user typed: results of the older query must not be
  // selectable until the current text has its own results.
  const stale = trimmed !== q;

  const setInput = useCallback(
    (node: HTMLInputElement | null) => {
      localInputRef.current = node;
      if (typeof inputRef === 'function') inputRef(node);
      else if (inputRef) (inputRef as { current: HTMLInputElement | null }).current = node;
    },
    [inputRef],
  );

  useEffect(() => {
    if (value === null && focusOnSearch) {
      localInputRef.current?.focus();
      setFocusOnSearch(false);
    }
  }, [value, focusOnSearch]);

  useEffect(() => {
    setActiveIndex(-1);
  }, [q]);

  useEffect(() => {
    if (!listReady || stale) {
      itemsRef.current = [];
      setActiveIndex(-1);
    }
  }, [listReady, stale]);

  const clearSearch = () => {
    setSearch('');
    setDuplicatePhone(null);
    setActiveIndex(-1);
  };

  const pick = (item: PickedCustomer) => {
    clearSearch();
    onChange({ id: item.id, name: item.name, phone: item.phone });
  };

  const onSearchChange = (next: string) => {
    setSearch(next);
    setDuplicatePhone(null);
    setActiveIndex(-1);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    if (event.key === 'Escape') {
      if (search !== '' || duplicatePhone !== null) {
        event.preventDefault();
        clearSearch();
      }
      return;
    }
    if (!listReady || stale) return;
    const current = itemsRef.current;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (current.length === 0) return;
      event.preventDefault();
      const forward = event.key === 'ArrowDown';
      setActiveIndex((index) => {
        const bounded = index >= current.length ? -1 : index;
        if (forward) return bounded < 0 ? 0 : (bounded + 1) % current.length;
        return bounded <= 0 ? current.length - 1 : bounded - 1;
      });
      return;
    }
    if (event.key === 'Enter') {
      if (current.length === 0) return;
      event.preventDefault();
      const chosen =
        activeIndex >= 0 && activeIndex < current.length ? current[activeIndex]! : current[0]!;
      pick({ id: chosen.id, name: chosen.name, phone: chosen.phone });
    }
  };

  const quickAdd = canQuickAdd ? (
    <>
      <div>
        <Button
          variant="outline"
          className="min-h-11"
          disabled={disabled}
          onClick={() => {
            if (!disabled) setQuickOpen(true);
          }}
        >
          {t('addQuick')}
        </Button>
      </div>
      <QuickAddCustomer
        open={quickOpen}
        onOpenChange={setQuickOpen}
        onCreated={(customer) => {
          setQuickOpen(false);
          clearSearch();
          onChange(customer);
        }}
        onPhoneExists={(typedPhone) => {
          setQuickOpen(false);
          setSearch(typedPhone);
          setDuplicatePhone(typedPhone);
          setActiveIndex(-1);
        }}
      />
    </>
  ) : null;

  if (value !== null) {
    return (
      <div className="flex flex-col gap-2">
        <div role="group" aria-label={t('selected')} className="flex flex-wrap items-center gap-2">
          <span
            className={cn(
              'inline-flex min-h-11 max-w-full items-center gap-2 rounded-control border border-line bg-surface px-3 text-sm text-ink',
              disabled && 'opacity-50',
            )}
          >
            <span className="truncate font-medium">{customerLabel(value.name, t('unnamed'))}</span>
            {value.phone ? <span className="text-ink-muted">{value.phone}</span> : null}
          </span>
          <Button
            variant="outline"
            className="min-h-11"
            disabled={disabled}
            onClick={() => {
              if (disabled) return;
              clearSearch();
              onChange(null);
              setFocusOnSearch(true);
            }}
          >
            {t('change')}
          </Button>
        </div>
        {quickAdd}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-1">
        <label htmlFor={inputId} className="text-sm font-medium text-ink">
          {t('label')}
        </label>
        <Input
          ref={setInput}
          id={inputId}
          role="combobox"
          aria-expanded={listReady && !stale && !disabled}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={
            listReady && !stale && activeIndex >= 0 ? optionId(listId, activeIndex) : undefined
          }
          aria-haspopup="listbox"
          autoComplete="off"
          maxLength={CUSTOMER_SEARCH_MAX}
          value={search}
          disabled={disabled}
          onChange={(event) => onSearchChange(event.target.value)}
          onKeyDown={onKeyDown}
        />
      </div>
      {belowMin ? <p className="text-sm text-ink-muted">{t('hint')}</p> : null}
      {listReady ? (
        <CustomerResults
          listId={listId}
          q={q}
          stale={stale}
          activeIndex={activeIndex}
          disabled={disabled}
          isDuplicateLookup={isDuplicateLookup}
          itemsRef={itemsRef}
          onPick={pick}
        />
      ) : null}
      {quickAdd}
    </div>
  );
}

function CustomerResults({
  listId,
  q,
  stale,
  activeIndex,
  disabled,
  isDuplicateLookup,
  itemsRef,
  onPick,
}: Readonly<{
  listId: string;
  q: string;
  stale: boolean;
  activeIndex: number;
  disabled: boolean;
  isDuplicateLookup: boolean;
  itemsRef: { current: CustomerListItem[] };
  onPick: (item: PickedCustomer) => void;
}>) {
  const t = useTranslations('retail.customer');
  const list = useCustomerList({ q });
  // Stale text, a first load or a refetch: nothing is selectable until the settled result of q.
  const busy = stale || list.isFetching;
  const items = busy ? NO_ITEMS : (list.data?.pages[0]?.items ?? NO_ITEMS);
  const { refetch } = list;

  useEffect(() => {
    itemsRef.current = items;
  }, [items, itemsRef]);

  const status = busy
    ? t('loading')
    : list.isError
      ? t('error')
      : items.length > 0
        ? t('results', { count: items.length })
        : t('noResults');

  return (
    <div className="flex flex-col gap-2">
      <span role="status" aria-live="polite" className="sr-only">
        {status}
      </span>
      {busy ? (
        <p className="text-sm text-ink-muted">{t('loading')}</p>
      ) : list.isError ? (
        <Notice tone="danger" live>
          <div className="flex flex-col gap-2">
            <span>{t('error')}</span>
            <Button
              variant="outline"
              className="min-h-11"
              disabled={disabled}
              onClick={() => void refetch()}
            >
              {t('retry')}
            </Button>
          </div>
        </Notice>
      ) : items.length > 0 ? (
        <>
          {isDuplicateLookup ? <Notice tone="info">{t('phoneExists')}</Notice> : null}
          <ul
            id={listId}
            role="listbox"
            aria-label={t('label')}
            className="flex max-h-64 flex-col overflow-y-auto rounded-control border border-line bg-surface-raised p-1 shadow-card"
          >
            {items.map((item, index) => (
              <li
                key={item.id}
                id={optionId(listId, index)}
                role="option"
                aria-selected={index === activeIndex}
                aria-disabled={disabled || undefined}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  if (!disabled) onPick({ id: item.id, name: item.name, phone: item.phone });
                }}
                className={cn(
                  'flex min-h-11 cursor-pointer flex-wrap items-center justify-between gap-x-3 rounded-control px-3 py-2 text-sm text-ink',
                  index === activeIndex && 'bg-brand-soft text-brand',
                  disabled && 'cursor-not-allowed opacity-50',
                )}
              >
                <span className="font-medium">{customerLabel(item.name, t('unnamed'))}</span>
                {item.phone ? <span className="text-ink-muted">{item.phone}</span> : null}
              </li>
            ))}
          </ul>
        </>
      ) : isDuplicateLookup ? (
        <Notice tone="warning">{t('phoneExistsNone')}</Notice>
      ) : null}
    </div>
  );
}
