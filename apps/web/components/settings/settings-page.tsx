'use client';
// Tenant and branch settings (US-TEN-08, 09). Needs tenant.settings; the API refuses everything else
// with 403, so the page is only drawn for holders and the buttons inside need no further check.
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { can, useMe } from '@/lib/auth/use-me';
import { BranchesPanel } from './branches-panel';
import { LogoField } from './logo-field';
import { TenantForm } from './tenant-form';

export function SettingsPage() {
  const t = useTranslations('settings');
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !can(me.data, 'tenant.settings')) return <ForbiddenPage />;
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-6">
      <h1 className="text-2xl font-bold">{t('title')}</h1>
      <LogoField />
      <TenantForm />
      <BranchesPanel showQuota={can(me.data, 'subscription.manage')} />
    </main>
  );
}
