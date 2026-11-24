'use client';
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { SETTINGS_TABS, visibleTabs } from '@/components/app/nav';
import { TabbedFrame } from '@/components/app/tabbed-frame';
import type { Me } from '@/lib/auth/use-me';
import { useTenantProfile } from '@/lib/tenant/queries';

export function SettingsFrame({
  me,
  current,
  children,
}: Readonly<{ me: Me; current: string; children: ReactNode }>) {
  const t = useTranslations('settings');
  const tenant = useTenantProfile();
  const tabs = visibleTabs(SETTINGS_TABS, me).map((tab) => ({
    href: tab.href,
    label: t(
      `tabs.${tab.key}` as
        | 'tabs.info'
        | 'tabs.branches'
        | 'tabs.channel'
        | 'tabs.booking'
        | 'tabs.shifts'
        | 'tabs.quickReplies'
        | 'tabs.customerData'
        | 'tabs.campaign'
        | 'tabs.notifications'
        | 'tabs.appearance',
    ),
  }));
  return (
    <TabbedFrame
      eyebrow={tenant.data?.name ? t('frame.eyebrow', { name: tenant.data.name }) : undefined}
      title={t('title')}
      description={t('frame.description')}
      tabsLabel={t('frame.tabs')}
      tabs={tabs}
      current={current}
    >
      {children}
    </TabbedFrame>
  );
}
