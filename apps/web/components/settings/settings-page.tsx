'use client';
// Permission checks here control presentation only; every API request checks access on the server.
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { ThemeSwitch } from '@/components/ui/theme-switch';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, useMe } from '@/lib/auth/use-me';
import { TIME_ZONE } from '@/lib/i18n';
import { BranchesPanel } from './branches-panel';
import { LogoField } from './logo-field';
import { SettingsFrame } from './settings-frame';
import { TenantForm } from './tenant-form';

export function SettingsPage() {
  const t = useTranslations('settings');
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !can(me.data, 'tenant.settings')) return <ForbiddenPage />;
  return (
    <SettingsFrame me={me.data} current="/cai-dat">
      <div className="grid items-start gap-4 min-[1101px]:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Card>
          <CardHeader>
            <CardTitle as="h2">{t('brand.title')}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-5">
            <LogoField />
            <TenantForm />
            <dl className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
              <dt className="text-ink-muted">{t('brand.timeZone')}</dt>
              <dd>{t('brand.timeZoneValue', { zone: TIME_ZONE })}</dd>
            </dl>
          </CardContent>
        </Card>
        {can(me.data, 'subscription.manage') ? <PlanCard /> : null}
      </div>
    </SettingsFrame>
  );
}

function PlanCard() {
  const t = useTranslations('settings.plan');
  const session = useAuthSession();
  const subscription = useQuery({
    queryKey: ['subscription'],
    queryFn: () => unwrap(session.api().GET('/tenant/subscription')),
  });
  if (subscription.isError) return <Notice tone="danger">{t('loadError')}</Notice>;
  if (!subscription.data) return <Skeleton className="h-40" />;
  const { plan, usedBranches, branchQuota, usedUsers, userQuota } = subscription.data;
  const progress = Math.min(100, Math.round((usedBranches / Math.max(1, branchQuota)) * 100));
  return (
    <Card>
      <CardHeader>
        <div className="uppercase">
          <Badge tone="brand">{plan.name}</Badge>
        </div>
        <CardTitle as="h2">{t('title')}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-ink-muted">
          {t('usage', { usedBranches, branchQuota, usedUsers, userQuota })}
        </p>
        <div aria-hidden="true" className="h-2 overflow-hidden rounded-full bg-line">
          <div className="h-full rounded-full bg-brand" style={{ width: `${progress}%` }} />
        </div>
      </CardContent>
    </Card>
  );
}

export function BranchesPage() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !can(me.data, 'tenant.settings')) return <ForbiddenPage />;
  return (
    <SettingsFrame me={me.data} current="/cai-dat/co-so">
      <BranchesPanel showQuota={can(me.data, 'subscription.manage')} />
    </SettingsFrame>
  );
}

export function AppearancePage() {
  const t = useTranslations('settings.appearance');
  const me = useMe();
  if (!me.data) return null;
  return (
    <SettingsFrame me={me.data} current="/cai-dat/giao-dien">
      <Card>
        <CardHeader>
          <CardTitle as="h2">{t('title')}</CardTitle>
          <CardDescription>{t('body')}</CardDescription>
        </CardHeader>
        <CardContent>
          <ThemeSwitch />
        </CardContent>
      </Card>
    </SettingsFrame>
  );
}
