'use client';

import { InventoryGate } from '@/components/inventory/inventory-gate';
import { SuppliersTab } from '@/components/inventory/suppliers-tab';
import { useMe } from '@/lib/auth/use-me';

function SuppliersContent() {
  const me = useMe();
  if (!me.data) return null;

  return <SuppliersTab me={me.data} />;
}

export default function Page() {
  return (
    <InventoryGate>
      <SuppliersContent />
    </InventoryGate>
  );
}
