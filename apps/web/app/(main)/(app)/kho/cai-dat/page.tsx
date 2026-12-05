'use client';

import { InventoryFrame } from '@/components/inventory/inventory-frame';
import { InventoryGate } from '@/components/inventory/inventory-gate';
import { InventorySettingsPanel } from '@/components/inventory/inventory-settings-panel';
import { MinLevelsPanel } from '@/components/inventory/min-levels-panel';
import { WarehousesPanel } from '@/components/inventory/warehouses-panel';
import { useMe } from '@/lib/auth/use-me';

// One frame (one main, heading and tab strip) around the three configuration panels.
function SettingsContent() {
  const me = useMe();
  if (!me.data) return null;

  return (
    <InventoryFrame me={me.data}>
      <InventorySettingsPanel me={me.data} />
      <MinLevelsPanel me={me.data} embedded />
      <WarehousesPanel me={me.data} embedded />
    </InventoryFrame>
  );
}

export default function Page() {
  return (
    <InventoryGate>
      <SettingsContent />
    </InventoryGate>
  );
}
