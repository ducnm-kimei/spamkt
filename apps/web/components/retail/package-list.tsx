'use client';
// S25-07c: catalogue package templates sold at the counter. Filtering is client-side over the
// template list returned by the API; nothing is written here.
import { useMemo, useState, type ReactNode, type Ref } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api/client';
import { formatVnd } from '@/lib/booking/services';
import { useCustomerPackageTemplates } from '@/lib/packages/queries';
import { templateSummary } from '@/lib/packages/templates';
import { ItemListbox, type ListItem } from './item-listbox';

export function PackageBrowser({
  onAdd,
  inputRef,
  custom,
}: Readonly<{
  onAdd: (template: {
    id: string;
    name: string;
    itemsSummary: string;
    referencePriceVnd: number | null;
  }) => void;
  inputRef?: Ref<HTMLInputElement>;
  /** The custom package form; hidden together with the templates when the plan forbids packages. */
  custom?: ReactNode;
}>) {
  const t = useTranslations('retail.catalog');
  const [search, setSearch] = useState('');
  const templatesQuery = useCustomerPackageTemplates(true);
  const templates = templatesQuery.data;

  const items = useMemo<ListItem[]>(() => {
    if (!templates) return [];
    const needle = search.trim().toLocaleLowerCase('vi');
    const list: ListItem[] = [];
    for (const template of templates) {
      if (needle !== '' && !template.name.toLocaleLowerCase('vi').includes(needle)) continue;
      list.push({
        id: template.id,
        label: template.name,
        detail:
          template.referencePriceVnd === null
            ? t('typePrice')
            : formatVnd(template.referencePriceVnd),
        hint: templateSummary(template),
        disabled: false,
      });
    }
    return list;
  }, [templates, search, t]);

  const exclusive = <Notice tone="info">{t('packageExclusive')}</Notice>;

  if (templatesQuery.isError) {
    const { error } = templatesQuery;
    const forbidden = error instanceof ApiError && error.status === 403;
    return (
      <div className="flex flex-col gap-4">
        {exclusive}
        {forbidden ? null : custom}
        {forbidden ? (
          <Notice tone="info">{t('packagesUnavailable')}</Notice>
        ) : (
          <Notice tone="danger" live>
            <div className="flex flex-col gap-2">
              <span>{t('error')}</span>
              <Button
                variant="outline"
                className="min-h-11"
                onClick={() => void templatesQuery.refetch()}
              >
                {t('retry')}
              </Button>
            </div>
          </Notice>
        )}
      </div>
    );
  }
  if (templatesQuery.isPending) {
    return (
      <div className="flex flex-col gap-4">
        {exclusive}
        {custom}
        <Skeleton role="status" aria-label={t('loading')} className="h-14 w-full" />
      </div>
    );
  }

  const pick = (id: string) => {
    const found = templates?.find((template) => template.id === id);
    if (found) {
      onAdd({
        id: found.id,
        name: found.name,
        itemsSummary: templateSummary(found),
        referencePriceVnd: found.referencePriceVnd,
      });
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {exclusive}
      {custom}
      <ItemListbox
        searchLabel={t('packages')}
        searchPlaceholder={t('searchPackages')}
        value={search}
        onValueChange={setSearch}
        items={items}
        onPick={pick}
        emptyText={t('emptyPackages')}
        inputRef={inputRef}
      />
    </div>
  );
}
