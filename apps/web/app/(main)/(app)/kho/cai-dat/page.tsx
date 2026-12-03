'use client';

import { InventoryGate } from '@/components/inventory/inventory-gate';
import { WarehousesPanel } from '@/components/inventory/warehouses-panel';
import { useMe } from '@/lib/auth/use-me';

function WarehousesContent() {
  const me = useMe();
  if (!me.data) return null;

  return <WarehousesPanel me={me.data} />;
}

export default function Page() {
  return (
    <InventoryGate>
      <WarehousesContent />
    </InventoryGate>
  );
}
