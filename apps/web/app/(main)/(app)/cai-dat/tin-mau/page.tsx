'use client';
// S3-17j; US-INB-13; brainstorm §3; invariants 2, 3: display only, the API checks chat.assign (and
// tenant.settings for a whole-spa reply) on every call.
import { ForbiddenPage } from '@/components/app/status-page';
import { QuickRepliesPanel } from '@/components/settings/quick-replies-panel';
import { SettingsFrame } from '@/components/settings/settings-frame';
import { can, useMe } from '@/lib/auth/use-me';

export default function Page() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !can(me.data, 'chat.assign')) return <ForbiddenPage />;
  return (
    <SettingsFrame me={me.data} current="/cai-dat/tin-mau">
      <QuickRepliesPanel me={me.data} />
    </SettingsFrame>
  );
}
