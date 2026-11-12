'use client';
// S3-19f; US-PUSH-02, -09; brainstorm §3.7; invariant 2: every staff member has this tab (their own
// devices only; the API answers per user and session), so there is no permission check here.
import { SettingsFrame } from '@/components/settings/settings-frame';
import { PushDeviceCard } from '@/components/settings/push-device-card';
import { useMe } from '@/lib/auth/use-me';

export default function Page() {
  const me = useMe();
  if (me.isPending || !me.data) return null;
  return (
    <SettingsFrame me={me.data} current="/cai-dat/thong-bao">
      <div className="grid grid-cols-2 items-start gap-5 phone:grid-cols-1">
        <PushDeviceCard />
      </div>
    </SettingsFrame>
  );
}
