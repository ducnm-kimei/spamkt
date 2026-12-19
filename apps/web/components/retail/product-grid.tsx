'use client';
// S25-05e; Q-91: active retail products of the branch with the default-warehouse stock hint.
// Sellable numbers are client-side hints (expired lots excluded, fractional stock floored);
// the API stays the authority.
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type Ref } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { formatVnd } from '@/lib/booking/services';
import type { Product } from '@/lib/inventory/products';
import { INVENTORY_QUERY_KEY } from '@/lib/inventory/queries';
import { useRetailCatalog } from '@/lib/retail/queries';
import { useDebounced } from '@/lib/retail/use-debounced';
import { ItemListbox, type ListItem } from './item-listbox';

const SEARCH_DEBOUNCE_MS = 300;

export function ProductBrowser({
  branchId,
  onAdd,
  inputRef,
}: Readonly<{
  branchId: string;
  onAdd: (product: Product, sellable: number | null) => void;
  inputRef?: Ref<HTMLInputElement>;
}>) {
  const t = useTranslations('retail.catalog');
  const client = useQueryClient();
  const [search, setSearch] = useState('');
  const [showSoldOut, setShowSoldOut] = useState(false);
  const q = useDebounced(search.trim(), SEARCH_DEBOUNCE_MS);
  const catalog = useRetailCatalog({ branchId, q });

  const items = useMemo<ListItem[]>(() => {
    if (catalog.status !== 'ready') return [];
    return catalog.tiles
      .filter((tile) => showSoldOut || tile.sellable > 0)
      .map(({ product, sellable }) => {
        const soldOut = sellable <= 0;
        return {
          id: product.id,
          label: product.name,
          detail: product.salePriceVnd == null ? t('typePrice') : formatVnd(product.salePriceVnd),
          hint: soldOut
            ? `${t('soldOut')} · ${product.code}`
            : `${t('stock', { count: sellable })} · ${product.code}`,
          disabled: soldOut,
        };
      });
  }, [catalog.status, catalog.tiles, showSoldOut, t]);

  if (catalog.status === 'pending') {
    return <Skeleton role="status" aria-label={t('loading')} className="h-14 w-full" />;
  }
  if (catalog.status === 'noDefaultWarehouse') {
    return <Notice tone="warning">{t('noWarehouse')}</Notice>;
  }
  if (catalog.status === 'error') {
    return (
      <Notice tone="danger" live>
        <div className="flex flex-col gap-2">
          <span>{t('error')}</span>
          <Button
            variant="outline"
            className="min-h-11"
            onClick={() => void client.invalidateQueries({ queryKey: INVENTORY_QUERY_KEY })}
          >
            {t('retry')}
          </Button>
        </div>
      </Notice>
    );
  }

  const pick = (id: string) => {
    const tile = catalog.tiles.find((entry) => entry.product.id === id);
    if (tile) onAdd(tile.product, tile.sellable);
  };

  return (
    <div className="flex flex-col gap-3">
      {catalog.truncated ? <Notice tone="info">{t('truncated')}</Notice> : null}
      <ItemListbox
        searchLabel={t('products')}
        searchPlaceholder={t('searchProducts')}
        value={search}
        onValueChange={setSearch}
        items={items}
        onPick={pick}
        emptyText={t('empty')}
        inputRef={inputRef}
      >
        <label className="inline-flex min-h-11 w-fit cursor-pointer items-center gap-2 text-sm text-ink">
          <input
            type="checkbox"
            className="size-4 accent-brand"
            checked={showSoldOut}
            onChange={(event) => setShowSoldOut(event.target.checked)}
          />
          {t('showSoldOut')}
        </label>
        {catalog.hasMoreProducts ? (
          <Button
            variant="outline"
            className="min-h-11 w-fit"
            disabled={catalog.isFetchingMore}
            onClick={catalog.fetchMoreProducts}
          >
            {t('moreProducts')}
          </Button>
        ) : null}
      </ItemListbox>
    </div>
  );
}
