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
