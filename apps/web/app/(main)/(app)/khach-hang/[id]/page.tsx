// S3-18c; US-CUS-02; brainstorm §3.4; invariant 2: one customer profile. A malformed id is a 404
// here; scope and permission are the API's answer inside <CustomerProfile>.
import { notFound } from 'next/navigation';
import { CustomerProfile } from '@/components/customers/customer-profile';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function Page({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const { tab } = await searchParams;
  return <CustomerProfile id={id} initialTab={typeof tab === 'string' ? tab : undefined} />;
}
