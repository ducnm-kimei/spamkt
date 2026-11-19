'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { SearchBox } from '@/components/ui/search-box';
import { useAppointmentCustomers, type PickerCustomer } from '@/lib/appointments/queries';
import { can, type Me } from '@/lib/auth/use-me';

export function CustomerPicker({
  me,
  value,
  onChange,
}: Readonly<{
  me: Me;
  value: Pick<PickerCustomer, 'id' | 'name'> | null;
  onChange: (value: Pick<PickerCustomer, 'id' | 'name'> | null) => void;
}>) {
  const t = useTranslations('appointments.form');
  const [text, setText] = useState('');
  const [debounced, setDebounced] = useState('');
  const allowed = can(me, 'customer.view');
  const term = text.trim();
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(term), 250);
    return () => clearTimeout(timer);
  }, [term]);
  const searching = allowed && !value && term === debounced;
  const results = useAppointmentCustomers(me, debounced, searching);
  const items = results.data?.pages.flatMap((page) => page.items) ?? [];
  const name = (item: Pick<PickerCustomer, 'id' | 'name'>) => item.name ?? t('guest');

  return (
    <div className="grid gap-1 text-sm">
      <span className="font-medium">{t('customer')}</span>
      {allowed && value ? (
        <div className="flex items-center justify-between gap-2 rounded-control border border-line px-2">
          <span className="min-w-0 break-words">{name(value)}</span>
          <Button variant="ghost" onClick={() => onChange(null)}>
            {t('changeCustomer')}
          </Button>
        </div>
      ) : (
        <SearchBox
          label={t('searchCustomer')}
          placeholder={t('searchCustomer')}
          value={text}
          onChange={setText}
          disabled={!allowed}
          autoComplete="off"
          maxLength={100}
        />
      )}
      {!allowed ? <p className="text-ink-muted">{t('noCustomerPermission')}</p> : null}
      {searching && results.isFetching && !results.data ? (
        <p role="status">{t('searching')}</p>
      ) : null}
      {searching && results.isError ? (
        <div role="alert" className="text-danger">
          {t('customerError')}{' '}
          <Button
            variant="ghost"
            onClick={() =>
              void (results.isFetchNextPageError ? results.fetchNextPage() : results.refetch())
            }
          >
            {t('retry')}
          </Button>
        </div>
      ) : null}
      {searching && results.isSuccess && !items.length && !results.hasNextPage ? (
        <p role="status">{t('noCustomers')}</p>
      ) : null}
      {searching && items.length ? (
        <ul className="max-h-40 overflow-y-auto rounded-control border border-line">
          {items.map((item) => (
            <li key={item.id}>
              <Button
                variant="ghost"
                className="h-auto min-h-11 w-full flex-wrap justify-between whitespace-normal"
                onClick={() => {
                  onChange(item);
                  setText('');
                }}
              >
                <span className="break-words">{name(item)}</span>{' '}
                {/* CRM list phones are always masked on the server, even for reveal holders. */}
                {item.phone ? <span className="text-ink-muted">{item.phone}</span> : null}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {searching && results.hasNextPage && !results.isFetchNextPageError ? (
        <Button
          variant="outline"
          disabled={results.isFetching}
          onClick={() => void results.fetchNextPage()}
        >
          {t('moreCustomers')}
        </Button>
      ) : null}
    </div>
  );
}
