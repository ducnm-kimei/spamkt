'use client';
// S3-18c; US-CUS-02, US-CUS-04; brainstorm §3.4, §3.5; invariants 2, 7: the customer profile page.
// The summary shares its cache with the inbox panel. 403 and 404 say the same sentence. Only the
// open tab is mounted; the consent routes are asked only by the open consent tab (S3-18h) and skin or
// health data only by the open skin tab, whose unmount drops it from the cache (S3-18i, invariant 7).
import { UsersRound } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { WalkInDialog, type WalkInCustomer } from '@/components/appointments/walk-in-dialog';
import type { WalkInPreset } from '@/lib/appointments/walk-in';
import { PackagesTab } from '@/components/packages/packages-tab';
import { BillingTab } from '@/components/billing/billing-tab';
import { ClinicalTab } from '@/components/customers/clinical-tab';
import { ConsentTab } from '@/components/customers/consent-tab';
import { ConversationsTab } from '@/components/customers/conversations-tab';
import { OverviewTab } from '@/components/customers/overview-tab';
import { PortalCard } from '@/components/customers/portal-card';
import { ProfileHeader } from '@/components/customers/profile-header';
import { TimelineTab } from '@/components/customers/timeline-tab';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs } from '@/components/ui/tabs';
import { ApiError } from '@/lib/api/client';
import { can, useMe } from '@/lib/auth/use-me';
import { useCustomerSummary } from '@/lib/inbox/customer';

const TABS = [
  'overview',
  'history',
  'conversations',
  'packages',
  'billing',
  'clinical',
  'consent',
] as const;
type TabKey = (typeof TABS)[number];

/** Holds the walk-in dialog above the profile: a failed summary refetch replaces the whole profile,
 * and an unmounted dialog would lose the key it needs to resend an uncertain write. */
export function CustomerProfile({ id, initialTab }: Readonly<{ id: string; initialTab?: string }>) {
  const me = useMe();
  const [walkIn, setWalkIn] = useState<{
    routeId: string;
    customer: WalkInCustomer;
    preset?: WalkInPreset;
  } | null>(null);
  // Another profile closes the dialog for good: coming back must not reopen it.
  if (walkIn && walkIn.routeId !== id) setWalkIn(null);
  return (
    <>
      <ProfileView
        id={id}
        initialTab={initialTab}
        onWalkIn={(customer, preset) => setWalkIn({ routeId: id, customer, preset })}
      />
      {walkIn?.routeId === id && me.data && can(me.data, 'customer.view') ? (
        <WalkInDialog
          key={id}
          me={me.data}
          customer={walkIn.customer}
          preset={walkIn.preset}
          onClose={() => setWalkIn(null)}
        />
      ) : null}
    </>
  );
}

function ProfileView({
  id,
  initialTab,
  onWalkIn,
}: Readonly<{
  id: string;
  initialTab?: string;
  onWalkIn: (customer: WalkInCustomer, preset?: WalkInPreset) => void;
}>) {
  const t = useTranslations('customers');
  const router = useRouter();
  const panelId = useId();
  const me = useMe();
  const [tab, setTab] = useState<TabKey>(TABS.find((k) => k === initialTab) ?? 'overview');
  const canView = me.data !== undefined && can(me.data, 'customer.view');
  const summary = useCustomerSummary(id, canView);
  const keptId = summary.data?.id;
  useEffect(() => {
    // A merged profile: follow the kept one.
    if (keptId !== undefined && keptId !== id) router.replace(`/khach-hang/${keptId}`);
  }, [keptId, id, router]);
  if (me.isPending) return null;
  if (!me.data || !canView) return <ForbiddenPage />;
  const back = (
    <Link
      href="/khach-hang"
      className="inline-flex min-h-11 items-center font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
    >
      {t('profile.back')}
    </Link>
  );
  if (summary.isError) {
    const missing =
      summary.error instanceof ApiError &&
      (summary.error.status === 403 || summary.error.status === 404);
    return (
      <div className="flex flex-col gap-4">
        {back}
        {missing ? (
          <EmptyState
            icon={UsersRound}
            title={t('profile.notFound')}
            description={t('profile.notFoundHint')}
          />
        ) : (
          <Notice tone="danger" live>
            <p className="font-medium">{t('profile.loadError')}</p>
            <Button variant="outline" className="mt-2" onClick={() => void summary.refetch()}>
              {t('profile.retry')}
            </Button>
          </Notice>
        )}
      </div>
    );
  }
  const profile = summary.data;
  if (!profile) {
    return (
      <div role="status" className="flex flex-col gap-3">
        <span className="sr-only">{t('profile.loading')}</span>
        <Skeleton className="h-24" />
        <Skeleton className="h-48" />
      </div>
    );
  }
  if (profile.id !== id) return null;
  const customerName = profile.nickname ?? profile.fullName ?? profile.displayName;
  // No parameter: the walk-in button passes its click event.
  const openWalkIn = () => onWalkIn({ id: profile.id, name: customerName });
  const openFirstUse = (preset: WalkInPreset) =>
    onWalkIn({ id: profile.id, name: customerName }, preset);
  const items = TABS.map((key) => ({
    value: key,
    label: t(`tabs.${key}`),
    panelId: `${panelId}-${key}`,
  }));
  return (
    <div className="flex flex-col gap-4">
      {back}
      <ProfileHeader profile={profile} />
      <PortalCard customerId={profile.id} />
      <Tabs
        label={t('profile.tabs')}
        items={items}
        value={tab}
        onChange={(v) => setTab(v as TabKey)}
      />
      <div role="tabpanel" id={`${panelId}-${tab}`} aria-label={t(`tabs.${tab}`)} tabIndex={0}>
        {tab === 'overview' ? (
          <OverviewTab profile={profile} onWalkIn={openWalkIn} />
        ) : tab === 'history' ? (
          <TimelineTab customerId={profile.id} />
        ) : tab === 'conversations' ? (
          <ConversationsTab conversations={profile.conversations} />
        ) : tab === 'packages' ? (
          <PackagesTab customerId={profile.id} onWalkIn={openWalkIn} onFirstUse={openFirstUse} />
        ) : tab === 'billing' ? (
          <BillingTab customerId={profile.id} customerName={customerName ?? t('unnamed')} />
        ) : tab === 'consent' ? (
          <ConsentTab customerId={profile.id} />
        ) : tab === 'clinical' ? (
          <ClinicalTab customerId={profile.id} />
        ) : null}
      </div>
    </div>
  );
}
