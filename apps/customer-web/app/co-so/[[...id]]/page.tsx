import { notFound } from 'next/navigation';
import { BranchDetail, BranchList } from '../../../components/branch-views';

// Kept here, not in the 'use client' portal module: a server component would only get a client
// reference for a value exported from there. Any case is accepted; the id is lower-cased before use.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `/co-so` lists the published branches, `/co-so/<uuid>` shows one; anything else is a 404. */
export default async function BranchesPage({ params }: { params: Promise<{ id?: string[] }> }) {
  const { id } = await params;
  if (id === undefined || id.length === 0) return <BranchList />;
  const [first] = id;
  if (id.length !== 1 || first === undefined || !UUID_RE.test(first)) notFound();
  return <BranchDetail id={first.toLowerCase()} />;
}
