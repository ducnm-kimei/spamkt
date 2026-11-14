'use client';
// S3-17d; US-INB-12; brainstorm §3.8: the phones' notification page (desktop can open it too).
import { useTranslations } from 'use-intl';
import { NotificationList } from '@/components/app/notification-list';
import { PageHeading } from '@/components/ui/page-heading';

export default function Page() {
  const t = useTranslations('shell.notifications');
  return (
    <div className="flex flex-col gap-4">
      <PageHeading title={t('title')} />
      <NotificationList />
    </div>
  );
}
