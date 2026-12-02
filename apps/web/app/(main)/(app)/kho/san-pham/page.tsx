'use client';

import { InventoryGate } from '@/components/inventory/inventory-gate';
import { ProductsTab } from '@/components/inventory/products-tab';
import { useMe } from '@/lib/auth/use-me';

function ProductsContent() {
  const me = useMe();
  if (!me.data) return null;

  return <ProductsTab me={me.data} />;
}

export default function Page() {
  return (
    <InventoryGate>
      <ProductsContent />
    </InventoryGate>
  );
}
