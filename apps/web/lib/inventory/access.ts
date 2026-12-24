import { can, type Me } from '@/lib/auth/use-me';

type InventoryMe = Pick<Me, 'permissions'>;

export function canViewInventory(me: InventoryMe): boolean {
  return can(me, 'inventory.view') || can(me, 'inventory.manage');
}

export function canManageAll(me: InventoryMe): boolean {
  return me.permissions['inventory.manage']?.all === true;
}

export function manageCoversBranch(me: InventoryMe, branchId: string): boolean {
  const manage = me.permissions['inventory.manage'];
  return (
    manage !== undefined &&
    (manage.all || manage.branchIds.some((id) => id.toLowerCase() === branchId.toLowerCase()))
  );
}

export function manageCoversCentral(me: InventoryMe): boolean {
  return canManageAll(me);
}

export function canViewCost(me: InventoryMe): boolean {
  const cost = me.permissions['inventory.cost_view'];
  return cost !== undefined && (cost.all || cost.branchIds.length > 0);
}

/** Mirrors the API cost scope: a central warehouse (no branch) needs `all`; branch scopes only cover their own branch. */
export function costViewCoversWarehouse(
  me: InventoryMe,
  warehouse: { branchId: string | null },
): boolean {
  const cost = me.permissions['inventory.cost_view'];
  if (cost === undefined) return false;
  if (cost.all) return true;
  return (
    warehouse.branchId !== null &&
    cost.branchIds.some((id) => id.toLowerCase() === warehouse.branchId!.toLowerCase())
  );
}
