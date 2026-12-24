import { notFound } from 'next/navigation';
import { PackageDetail } from '../../../components/package-detail';

// Kept here, not in a 'use client' module (see `app/dich-vu/[id]/page.tsx`). Any case is accepted;
// the id is lower-cased before use.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `/lieu-trinh/<uuid>` shows one package of the signed-in customer; any other segment is a 404. */
export default async function PackagePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  return <PackageDetail id={id.toLowerCase()} />;
}
