'use client';
// S3-18l, S3-18m; US-CUS-03; brainstorm §3.16; invariants 2, 3: display only. Reading the definitions
// needs customer.view, writing needs tenant.settings; the API checks every call.
import { ForbiddenPage } from '@/components/app/status-page';
import { ConsentVersionCard } from '@/components/settings/consent-version-card';
import { CustomerFieldsPanel } from '@/components/settings/customer-fields-panel';
import { CustomerTagsPanel } from '@/components/settings/customer-tags-panel';
import { SettingsFrame } from '@/components/settings/settings-frame';
import { can, useMe } from '@/lib/auth/use-me';

export default function Page() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !can(me.data, 'tenant.settings') || !can(me.data, 'customer.view'))
    return <ForbiddenPage />;
  return (
    <SettingsFrame me={me.data} current="/cai-dat/du-lieu-khach">
      <CustomerFieldsPanel />
      <CustomerTagsPanel />
      <ConsentVersionCard />
    </SettingsFrame>
  );
}
