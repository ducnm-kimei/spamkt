'use client';

import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'use-intl';
import { TabbedFrame } from '@/components/app/tabbed-frame';
import { tabMatches, visibleInventoryTabs } from '@/components/app/nav';
import type { Me } from '@/lib/auth/use-me';
import type { AppMessages } from '@/lib/i18n';
import { canViewInventory } from '@/lib/inventory/access';

export function InventoryFrame({
  me,
  actions,
  children,
}: Readonly<{ me: Me; actions?: ReactNode; children: ReactNode }>) {
  const t = useTranslations('inventory');
  const pathname = usePathname() ?? '';
  const visible = canViewInventory(me) ? visibleInventoryTabs(me) : [];
  const tabs = visible.map((tab) => ({
    href: tab.href,
    label: t(`tabs.${tab.key}` as `tabs.${keyof AppMessages['inventory']['tabs']}`),
  }));

  return (
    <TabbedFrame
      eyebrow={t('frame.eyebrow')}
      title={t('frame.title')}
      description={t('frame.description')}
      actions={actions}
      tabsLabel={t('frame.tabsLabel')}
      tabs={tabs}
      current={visible.find((tab) => tabMatches(tab, pathname))?.href ?? pathname}
    >
      {children}
    </TabbedFrame>
  );
}
