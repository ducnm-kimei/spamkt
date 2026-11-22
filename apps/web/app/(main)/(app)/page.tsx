'use client';

import { ContentSkeleton } from '@/components/app/content-skeleton';
import { DashboardPage } from '@/components/dashboard/dashboard-page';
import { useMe } from '@/lib/auth/use-me';

export default function HomePage() {
  const me = useMe();
  if (me.isPending) return <ContentSkeleton />;
  if (!me.data) return null;
  return <DashboardPage me={me.data} />;
}
