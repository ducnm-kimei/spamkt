import { notFound } from 'next/navigation';
import { ChannelHealthTenant } from '../../../../../components/platform/channel-health-tenant';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function Page({ params }: Readonly<{ params: Promise<{ id: string }> }>) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  return <ChannelHealthTenant id={id} />;
}
