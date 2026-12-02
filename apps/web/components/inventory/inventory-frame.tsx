'use client';

import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'use-intl';
import { TabbedFrame } from '@/components/app/tabbed-frame';
import { INVENTORY_TABS, visibleTabs } from '@/components/app/nav';
import type { Me } from '@/lib/auth/use-me';
import { canViewInventory } from '@/lib/inventory/access';

export function InventoryFrame({ me, children }: Readonly<{ me: Me; children: ReactNode }>) {
  const t = useTranslations('inventory');
  const pathname = usePathname();
  const tabs = (canViewInventory(me) ? visibleTabs(INVENTORY_TABS, me) : []).map((tab) => ({
    href: tab.href,
    label: t(`tabs.${tab.key}` as 'tabs.products'),
  }));

  return (
    <TabbedFrame
      eyebrow={t('frame.eyebrow')}
      title={t('frame.title')}
      description={t('frame.description')}
      tabsLabel={t('frame.tabsLabel')}
      tabs={tabs}
      current={pathname}
    >
      {children}
    </TabbedFrame>
  );
}
