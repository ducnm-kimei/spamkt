'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import type { BranchChoice } from '@/lib/auth/branch-selection';
import type { Me } from '@/lib/auth/use-me';
import { useInventoryFeatures } from '@/lib/inventory/availability';
import { BranchSelector } from './branch-selector';
import { visibleNavItems } from './nav';
import { NavList } from './sidebar';
import { TenantBrand } from './tenant-brand';

export function MoreSheet({
  me,
  tenantName,
  tenantLogoUrl,
  branch,
  onChoose,
  open,
  onOpenChange,
  onLogout,
}: Readonly<{
  me: Me;
  tenantName?: string;
  tenantLogoUrl?: string | null;
  branch: BranchChoice;
  onChoose: (choice: BranchChoice) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onLogout: () => void;
}>) {
  const t = useTranslations('shell');
  const pathname = usePathname();
  const inventoryFeatures = useInventoryFeatures(me);
  useEffect(() => {
    onOpenChange(false);
  }, [pathname, onOpenChange]);

  const close = () => onOpenChange(false);
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('more.title')}
      footer={
        <Button variant="outline" onClick={onLogout}>
          {t('logout')}
        </Button>
      }
    >
      <TenantBrand name={tenantName} logoUrl={tenantLogoUrl} className="mb-3" />
      <div className="[&_ul]:grid [&_ul]:grid-cols-2 [&_ul]:gap-2 [&_ul]:space-y-0">
        <NavList items={visibleNavItems(me, undefined, inventoryFeatures)} onNavigate={close} />
      </div>
      <BranchSelector
        layout="inline"
        className="my-2"
        branches={me.branches}
        value={branch}
        onChange={onChoose}
      />
      <Link
        href="/tai-khoan"
        onClick={close}
        className="flex min-h-11 items-center rounded-control px-3 text-sm focus-visible:outline-2 focus-visible:outline-brand"
      >
        {t('nav.account')}
      </Link>
    </Dialog>
  );
}
