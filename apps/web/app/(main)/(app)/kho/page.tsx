'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'use-intl';
import { Skeleton } from '@/components/ui/skeleton';
import { InventoryGate } from '@/components/inventory/inventory-gate';
import { INVENTORY_TABS, visibleTabs } from '@/components/app/nav';
import { useMe } from '@/lib/auth/use-me';

function InventoryRedirect() {
  const router = useRouter();
  const t = useTranslations('inventory.gate');
  const me = useMe();
  const firstTab = me.data ? visibleTabs(INVENTORY_TABS, me.data)[0]?.href : undefined;

  useEffect(() => {
    if (firstTab) router.replace(firstTab);
  }, [firstTab, router]);

  return (
    <div role="status" aria-label={t('loading')} className="flex flex-col gap-4">
      <Skeleton className="h-10" />
      <Skeleton className="h-32" />
    </div>
  );
}

export default function Page() {
  return (
    <InventoryGate>
      <InventoryRedirect />
    </InventoryGate>
  );
}
