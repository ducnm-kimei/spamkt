'use client';

import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { Me } from '@/lib/auth/use-me';
import { inventoryQuantity, managesWarehouse, type StockAlert } from '@/lib/inventory/alerts';
import type { Warehouse } from '@/lib/inventory/warehouses';

export function StockAlertCard({
  row,
  warehouse,
  me,
}: Readonly<{
  row: StockAlert;
  warehouse?: Warehouse;
  me: Me;
}>) {
  const t = useTranslations('inventory.alerts');
  const date = row.kind === 'low_stock' ? '' : row.expiryDate.split('-').reverse().join('/');
  return (
    <li className="flex min-w-0 flex-col gap-3 rounded-card border border-line bg-surface-raised p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="break-words font-semibold">
          {row.productCode} · {row.productName}
        </h3>
        <Badge tone={row.kind === 'expired' ? 'danger' : 'warning'}>{t(row.kind)}</Badge>
      </div>
      <p className="break-words text-sm text-ink-muted">{warehouse?.name ?? row.warehouseId}</p>
      <p>{t('quantity', { quantity: inventoryQuantity(row.quantity), unit: row.baseUnit })}</p>
      {row.kind === 'low_stock' ? (
        <p>{t('minimum', { quantity: inventoryQuantity(row.minQuantity), unit: row.baseUnit })}</p>
      ) : (
        <>
          <p>
            {t('lot', { lot: row.lotCode })} · <time dateTime={row.expiryDate}>{date}</time>
          </p>
          <p>{t(row.daysLeft >= 0 ? 'daysLeft' : 'daysOver', { days: Math.abs(row.daysLeft) })}</p>
        </>
      )}
      {row.kind === 'low_stock' &&
      warehouse?.status === 'active' &&
      managesWarehouse(me, warehouse) ? (
        <Button asChild variant="outline" className="self-start">
          <Link href={`/kho/don-dat-hang?from=low_stock&warehouseId=${warehouse.id}`}>
            {t('purchase')}
          </Link>
        </Button>
      ) : null}
    </li>
  );
}
