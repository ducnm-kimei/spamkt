'use client';

import { useTranslations } from 'use-intl';
import { InventoryFrame } from '@/components/inventory/inventory-frame';
import { InventoryGate } from '@/components/inventory/inventory-gate';
import { useMe } from '@/lib/auth/use-me';

function ProductsContent() {
  const t = useTranslations('inventory.products');
  const me = useMe();
  if (!me.data) return null;

  return (
    <InventoryFrame me={me.data}>
      <section className="rounded-card border border-line bg-surface-raised p-6">
        <h2 className="text-lg font-semibold">{t('pending')}</h2>
      </section>
    </InventoryFrame>
  );
}

export default function Page() {
  return (
    <InventoryGate>
      <ProductsContent />
    </InventoryGate>
  );
}
