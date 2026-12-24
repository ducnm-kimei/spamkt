'use client';

import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CatalogThumb } from '@/components/ui/catalog-thumb';
import { conversionHint } from '@/lib/inventory/product-form';
import type { Product } from '@/lib/inventory/products';
import { LowStockBadge } from './low-stock-badge';

interface Props {
  products: Product[];
  canManageAll: boolean;
  busy: boolean;
  onEdit: (product: Product) => void;
  onArchive: (product: Product) => void;
  onRestore: (product: Product) => void;
}

function ProductActions({
  product,
  busy,
  onEdit,
  onArchive,
  onRestore,
}: Readonly<Omit<Props, 'products' | 'canManageAll'> & { product: Product }>) {
  const t = useTranslations('inventory.products');
  const archived = product.status === 'archived';
  return (
    <div className="flex flex-wrap gap-1">
      <Button
        variant="ghost"
        size="sm"
        aria-disabled={busy}
        aria-label={t('actions.editNamed', { name: product.name })}
        onClick={() => onEdit(product)}
      >
        {t('actions.edit')}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        aria-disabled={busy}
        aria-label={t(archived ? 'actions.restoreNamed' : 'actions.archiveNamed', {
          name: product.name,
        })}
        onClick={() => (archived ? onRestore(product) : onArchive(product))}
      >
        {t(archived ? 'actions.restore' : 'actions.archive')}
      </Button>
    </div>
  );
}

function Units({ product }: Readonly<{ product: Product }>) {
  return (
    <div className="flex flex-col gap-1 break-words">
      <span>{product.baseUnit}</span>
      {product.units.map((unit) => (
        <span key={unit.id} className="text-xs text-ink-muted">
          {conversionHint(unit, product.baseUnit)}
        </span>
      ))}
    </div>
  );
}

export function ProductTable(props: Readonly<Props>) {
  const t = useTranslations('inventory.products');
  const columns = ['code', 'name', 'category', 'kind', 'baseUnit', 'status'] as const;
  const status = (product: Product) => (
    <Badge tone={product.status === 'active' ? 'success' : 'neutral'}>
      {t(`status.${product.status}`)}
    </Badge>
  );
  return (
    <>
      <div className="hidden rounded-card border border-line bg-surface-raised md:block">
        <table className="w-full table-fixed text-left text-sm">
          <caption className="sr-only">{t('caption')}</caption>
          <thead className="border-b border-line text-ink-muted">
            <tr>
              {columns.map((column) => (
                <th key={column} scope="col" className="p-3 font-medium">
                  {t(`columns.${column}`)}
                </th>
              ))}
              {props.canManageAll ? (
                <th scope="col" className="w-36 p-3">
                  <span className="sr-only">{t('columns.actions')}</span>
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {props.products.map((product) => (
              <tr key={product.id} className="align-top">
                <td className="break-words p-3 font-mono text-xs text-ink-muted">{product.code}</td>
                <th scope="row" className="break-words p-3 font-semibold">
                  <div className="flex items-start gap-3">
                    <CatalogThumb imageUrl={product.imageUrl} />
                    <div className="min-w-0">
                      {product.name}
                      <div>
                        {/* ProductDto has no stock data. S8-15 will supply lowStock from the stock API. */}
                        <LowStockBadge lowStock={undefined} />
                      </div>
                    </div>
                  </div>
                </th>
                <td className="break-words p-3">{product.category ?? t('noCategory')}</td>
                <td className="p-3">{t(`kind.${product.kind}`)}</td>
                <td className="p-3">
                  <Units product={product} />
                </td>
                <td className="p-3">{status(product)}</td>
                {props.canManageAll ? (
                  <td className="p-2">
                    <ProductActions {...props} product={product} />
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul aria-label={t('caption')} className="flex flex-col gap-3 md:hidden">
        {props.products.map((product) => (
          <li
            key={product.id}
            className="min-w-0 rounded-card border border-line bg-surface-raised p-4"
          >
            <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
              <div className="flex min-w-0 items-start gap-3">
                <CatalogThumb imageUrl={product.imageUrl} />
                <div className="min-w-0">
                  <p className="break-words font-mono text-xs text-ink-muted">
                    {t('columns.code')}: {product.code}
                  </p>
                  <h2 className="break-words font-semibold">{product.name}</h2>
                </div>
              </div>
              {status(product)}
            </div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
              <dt className="text-ink-muted">{t('columns.category')}</dt>
              <dd className="break-words">{product.category ?? t('noCategory')}</dd>
              <dt className="text-ink-muted">{t('columns.kind')}</dt>
              <dd>{t(`kind.${product.kind}`)}</dd>
              <dt className="text-ink-muted">{t('columns.baseUnit')}</dt>
              <dd>
                <Units product={product} />
              </dd>
            </dl>
            <LowStockBadge lowStock={undefined} />
            {props.canManageAll ? (
              <div className="mt-3 border-t border-line pt-2">
                <ProductActions {...props} product={product} />
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </>
  );
}
