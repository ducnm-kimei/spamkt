'use client';

import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { Skeleton } from '@/components/ui/skeleton';
import { canViewInventory } from '@/lib/inventory/access';
import { useInventoryAvailability } from '@/lib/inventory/availability';
import { useMe } from '@/lib/auth/use-me';

export function InventoryGate({ children }: Readonly<{ children: ReactNode }>) {
  const t = useTranslations('inventory.gate');
  const me = useMe();
  const availability = useInventoryAvailability(me.data);

  if (me.isPending || availability === 'pending') {
    return (
      <div role="status" aria-label={t('loading')} className="flex flex-col gap-4">
        <Skeleton className="h-10" />
        <Skeleton className="h-32" />
      </div>
    );
  }
  if (!me.data || !canViewInventory(me.data) || availability === 'denied') return <ForbiddenPage />;
  if (availability === 'error') {
    return (
      <div role="alert" className="rounded-card border border-line bg-surface p-5 text-ink">
        {t('unavailable')}
      </div>
    );
  }
  if (availability === 'disabled') {
    return (
      <div role="status" className="rounded-card border border-line bg-surface p-5 text-ink">
        {t('disabled')}
      </div>
    );
  }
  return children;
}
