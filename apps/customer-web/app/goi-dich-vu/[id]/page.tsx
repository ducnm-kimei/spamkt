import { notFound } from 'next/navigation';
import { CatalogPackageDetail } from '../../../components/catalog-packages';

// Kept here, not in the 'use client' portal module: a server component would only get a client
// reference for a value exported from there. Any case is accepted; the id is lower-cased before use.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `/goi-dich-vu/<uuid>` shows one published package; any other segment is a 404. */
export default async function CatalogPackagePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  return <CatalogPackageDetail id={id.toLowerCase()} />;
}
