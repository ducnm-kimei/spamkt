'use client';
// Settings → Ứng dụng: every signed-in staff member may install the app on their own device
// (no permission check; there is no API call).
import { useTranslations } from 'use-intl';
import { InstallAppCard } from '@/components/settings/install-app-card';
import { SettingsFrame } from '@/components/settings/settings-frame';
import { useMe } from '@/lib/auth/use-me';

export function InstallAppPage() {
  const t = useTranslations('settings.install');
  const me = useMe();
  if (me.isPending || !me.data) return null;
  return (
    <SettingsFrame me={me.data} current="/cai-dat/ung-dung">
      <div className="max-w-2xl">
        <h2 className="sr-only">{t('pageTitle')}</h2>
        <InstallAppCard />
      </div>
    </SettingsFrame>
  );
}
