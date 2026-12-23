'use client';
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { SETTINGS_TABS, visibleTabs } from '@/components/app/nav';
import { TabbedFrame } from '@/components/app/tabbed-frame';
import type { Me } from '@/lib/auth/use-me';
import { isBookingAll } from '@/lib/booking/access';
import { usePortalAvailability } from '@/lib/portal/settings';
import { useTenantProfile } from '@/lib/tenant/queries';

type FrameProps = Readonly<{ me: Me; current: string; children: ReactNode }>;

export function SettingsFrame(props: FrameProps) {
  // The customer app screen needs no extra tenant API probe for its decorative eyebrow.
  return props.current === '/cai-dat/app-khach-hang' ? (
    <Frame {...props} />
  ) : (
    <TenantFrame {...props} />
  );
}

function TenantFrame(props: FrameProps) {
  const tenant = useTenantProfile();
  return <Frame {...props} tenantName={tenant.data?.name} />;
}

function Frame({ me, current, children, tenantName }: FrameProps & { tenantName?: string }) {
  const t = useTranslations('settings');
  const portal = usePortalAvailability(me);
  const available = visibleTabs(SETTINGS_TABS, me).filter(
    (tab) =>
      (tab.key !== 'customerApp' || portal === 'enabled') &&
      // The voucher catalogue is the whole spa's: a branch scope cannot open it.
      (tab.key !== 'voucher' || isBookingAll(me)),
  );
  const tabs = available.map((tab) => ({
    href: tab.href,
    label: t(
      `tabs.${tab.key}` as
        | 'tabs.info'
        | 'tabs.branches'
        | 'tabs.channel'
        | 'tabs.booking'
        | 'tabs.shifts'
        | 'tabs.voucher'
        | 'tabs.quickReplies'
        | 'tabs.customerData'
        | 'tabs.campaign'
        | 'tabs.customerApp'
        | 'tabs.notifications'
        | 'tabs.appearance'
        | 'tabs.install',
    ),
  }));
  return (
    <TabbedFrame
      eyebrow={tenantName ? t('frame.eyebrow', { name: tenantName }) : undefined}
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
