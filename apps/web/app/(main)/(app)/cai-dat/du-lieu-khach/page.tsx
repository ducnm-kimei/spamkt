'use client';
// S3-18l; US-CUS-03; brainstorm §3.16; invariants 2, 3: display only, the API checks
// tenant.settings on every custom field call.
import { ForbiddenPage } from '@/components/app/status-page';
import { CustomerFieldsPanel } from '@/components/settings/customer-fields-panel';
import { SettingsFrame } from '@/components/settings/settings-frame';
import { can, useMe } from '@/lib/auth/use-me';

export default function Page() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !can(me.data, 'tenant.settings')) return <ForbiddenPage />;
  return (
    <SettingsFrame me={me.data} current="/cai-dat/du-lieu-khach">
      <CustomerFieldsPanel />
    </SettingsFrame>
  );
}
