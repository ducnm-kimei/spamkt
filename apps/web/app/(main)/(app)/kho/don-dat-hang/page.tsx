'use client';

import { useRouter } from 'next/navigation';
import { Suspense, useEffect, useRef, useSyncExternalStore } from 'react';
import { useTranslations } from 'use-intl';
import { InventoryGate } from '@/components/inventory/inventory-gate';
import { PurchaseOrdersTab } from '@/components/inventory/purchase-orders-tab';
import { Skeleton } from '@/components/ui/skeleton';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { useMe } from '@/lib/auth/use-me';

export default function Page() {
  const t = useTranslations('inventory.purchaseOrders');
  const router = useRouter();
  const me = useMe();
  const session = useAuthSession();
  const generation = useSyncExternalStore(
    session.subscribe,
    () => session.identityGeneration(),
    () => 0,
  );
  const previousGeneration = useRef(generation);
  useEffect(() => {
    if (previousGeneration.current !== generation) {
      previousGeneration.current = generation;
      router.replace('/kho/don-dat-hang', { scroll: false });
    }
  }, [generation, router]);
  return (
    <InventoryGate>
      <Suspense
        fallback={
          <div role="status" aria-label={t('loading')}>
            <Skeleton className="h-36" />
          </div>
        }
      >
        {me.data ? (
          <PurchaseOrdersTab key={generation} me={me.data} generation={generation} />
        ) : null}
      </Suspense>
    </InventoryGate>
  );
}
