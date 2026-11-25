import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { CampaignDetailPage } from '../../../../../components/campaign/campaign-detail-page';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function Page({ params }: Readonly<{ params: Promise<{ id: string }> }>) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  return (
    <Suspense>
      <CampaignDetailPage id={id} />
    </Suspense>
  );
}
