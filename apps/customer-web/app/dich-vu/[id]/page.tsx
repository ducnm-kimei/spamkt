import { notFound } from 'next/navigation';
import { ServiceDetail } from '../../../components/service-detail';

// Kept here, not in the 'use client' portal module: a server component would only get a client
// reference for a value exported from there. Any case is accepted; the id is lower-cased before use.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `/dich-vu/<uuid>` shows one published service; any other segment is a 404. */
export default async function ServicePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  return <ServiceDetail id={id.toLowerCase()} />;
}
