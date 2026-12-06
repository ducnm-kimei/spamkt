'use client';

import { useRouter } from 'next/navigation';
import { Suspense, useEffect, useRef, useSyncExternalStore } from 'react';
import { useTranslations } from 'use-intl';
import { AlertsTab } from '@/components/inventory/alerts-tab';
import { InventoryGate } from '@/components/inventory/inventory-gate';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { useMe } from '@/lib/auth/use-me';

export default function Page() {
  const t = useTranslations('inventory.alerts');
  const me = useMe();
  const session = useAuthSession();
  const router = useRouter();
  const generation = useSyncExternalStore(
    session.subscribe,
    () => session.identityGeneration(),
    () => 0,
  );
  const previous = useRef(generation);
  useEffect(() => {
    if (previous.current !== generation) {
      previous.current = generation;
      router.replace('/kho/canh-bao', { scroll: false });
    }
  }, [generation, router]);
  return (
    <InventoryGate>
      <Suspense fallback={<p role="status">{t('loading')}</p>}>
        {me.data ? <AlertsTab key={generation} me={me.data} generation={generation} /> : null}
      </Suspense>
    </InventoryGate>
  );
}
