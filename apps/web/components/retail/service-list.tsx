'use client';
// S25-05e: standalone services sold at the counter. Filtering is client-side over the active
// services list returned by the API; nothing is written here.
import { useMemo, useState, type Ref } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { formatVnd } from '@/lib/booking/services';
import { useServiceOptions } from '@/lib/billing/mutations';
import { ItemListbox, type ListItem } from './item-listbox';

export function ServiceBrowser({
  onAdd,
  inputRef,
}: Readonly<{
  onAdd: (service: { id: string; name: string; priceVnd: number | null }) => void;
  inputRef?: Ref<HTMLInputElement>;
}>) {
  const t = useTranslations('retail.catalog');
  const [search, setSearch] = useState('');
  const servicesQuery = useServiceOptions();
  const services = servicesQuery.data;

  const items = useMemo<ListItem[]>(() => {
    if (!services) return [];
    const needle = search.trim().toLocaleLowerCase('vi');
    const list: ListItem[] = [];
    for (const service of services) {
      if (needle !== '' && !service.name.toLocaleLowerCase('vi').includes(needle)) continue;
      list.push({
        id: service.id,
        label: service.name,
        detail: service.priceVnd == null ? t('typePrice') : formatVnd(service.priceVnd),
        hint: null,
        disabled: false,
      });
    }
    return list;
  }, [services, search, t]);

  if (servicesQuery.isError) {
    return (
      <Notice tone="danger" live>
        <div className="flex flex-col gap-2">
          <span>{t('error')}</span>
          <Button
            variant="outline"
            className="min-h-11"
            onClick={() => void servicesQuery.refetch()}
          >
            {t('retry')}
          </Button>
        </div>
      </Notice>
    );
  }
  if (servicesQuery.isPending) {
    return <Skeleton role="status" aria-label={t('loading')} className="h-14 w-full" />;
  }

  const pick = (id: string) => {
    const found = services?.find((service) => service.id === id);
    if (found) onAdd({ id: found.id, name: found.name, priceVnd: found.priceVnd ?? null });
  };

  return (
    <ItemListbox
      searchLabel={t('services')}
      searchPlaceholder={t('searchServices')}
      value={search}
      onValueChange={setSearch}
      items={items}
      onPick={pick}
      emptyText={t('emptyServices')}
      inputRef={inputRef}
    />
  );
}
