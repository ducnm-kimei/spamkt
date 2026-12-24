'use client';
// S32-06c: vouchers sold at the counter. Filtering is client-side over the options the API returns
// (active vouchers only); nothing is written here.
import { useCallback, useMemo, useState, type Ref } from 'react';
import { useTranslations } from 'use-intl';
import type { VoucherOption } from '@spamkt/shared';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { formatVnd } from '@/lib/booking/services';
import { useVoucherOptions } from '@/lib/vouchers/queries';
import { ItemListbox, type ListItem } from './item-listbox';

/** "Face value · validity" of a voucher, for the catalogue and the cart line. */
export function useVoucherTerms() {
  const t = useTranslations('retail.catalog');
  return useCallback(
    (faceValueVnd: number, validDays: number | null) =>
      [
        t('faceValue', { amount: formatVnd(faceValueVnd) }),
        validDays === null ? t('noExpiry') : t('validDays', { days: validDays }),
      ].join(' · '),
    [t],
  );
}

export function VoucherBrowser({
  onAdd,
  inputRef,
}: Readonly<{
  onAdd: (option: VoucherOption) => void;
  inputRef?: Ref<HTMLInputElement>;
}>) {
  const t = useTranslations('retail.catalog');
  const terms = useVoucherTerms();
  const [search, setSearch] = useState('');
  const optionsQuery = useVoucherOptions(true);
  const options = optionsQuery.data;

  const items = useMemo<ListItem[]>(() => {
    if (!options) return [];
    const needle = search.trim().toLocaleLowerCase('vi');
    const list: ListItem[] = [];
    for (const option of options) {
      if (needle !== '' && !option.name.toLocaleLowerCase('vi').includes(needle)) continue;
      list.push({
        id: option.id,
        label: option.name,
        detail: formatVnd(option.salePriceVnd),
        hint: terms(option.faceValueVnd, option.validDays),
        disabled: false,
      });
    }
    return list;
  }, [options, search, terms]);

  if (optionsQuery.isError) {
    return (
      <Notice tone="danger" live>
        <div className="flex flex-col gap-2">
          <span>{t('error')}</span>
          <Button
            variant="outline"
            className="min-h-11"
            onClick={() => void optionsQuery.refetch()}
          >
            {t('retry')}
          </Button>
        </div>
      </Notice>
    );
  }
  if (optionsQuery.isPending) {
    return <Skeleton role="status" aria-label={t('loading')} className="h-14 w-full" />;
  }

  const pick = (id: string) => {
    const found = options?.find((option) => option.id === id);
    if (found) onAdd(found);
  };

  return (
    <ItemListbox
      searchLabel={t('vouchers')}
      searchPlaceholder={t('searchVouchers')}
      value={search}
      onValueChange={setSearch}
      items={items}
      onPick={pick}
      emptyText={t('emptyVouchers')}
      inputRef={inputRef}
    />
  );
}
