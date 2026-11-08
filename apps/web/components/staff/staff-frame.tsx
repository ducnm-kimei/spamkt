'use client';
// "Nhân viên & quyền": the staff list and the role list as route tabs. Display only: each page
// checks its own permission first and the API still answers 403 on its own.
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { STAFF_TABS, visibleTabs } from '@/components/app/nav';
import { TabbedFrame } from '@/components/app/tabbed-frame';
import type { Me } from '@/lib/auth/use-me';

export function StaffFrame({
  me,
  current,
  actions,
  children,
}: Readonly<{ me: Me; current: string; actions?: ReactNode; children: ReactNode }>) {
  const t = useTranslations('staff');
  const tabs = visibleTabs(STAFF_TABS, me).map((tab) => ({
    href: tab.href,
    label: t(`frame.tab.${tab.key}` as 'frame.tab.staff' | 'frame.tab.roles'),
  }));
  return (
    <TabbedFrame
      eyebrow={t('frame.eyebrow')}
      title={t('frame.title')}
      description={t('frame.description')}
      actions={actions}
      tabsLabel={t('frame.tabs')}
      tabs={tabs}
      current={current}
    >
      {children}
    </TabbedFrame>
  );
}
