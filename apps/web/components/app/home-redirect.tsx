'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'use-intl';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';
import { useMe } from '@/lib/auth/use-me';
import { homePath } from './nav';

export function HomeRedirect() {
  const me = useMe();
  const router = useRouter();
  const t = useTranslations('shell');

  useEffect(() => {
    if (me.data) router.replace(homePath(me.data));
  }, [me.data, router]);

  return (
    <SkeletonGroup role="status" className="space-y-4 p-6">
      <span className="sr-only">{t('loading')}</span>
      <Skeleton className="h-8 w-48" />
      <Skeleton className="h-24 w-full" />
    </SkeletonGroup>
  );
}
