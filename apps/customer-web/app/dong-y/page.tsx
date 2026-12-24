import { ConsentScreen } from '../../components/consent-screen';
import { consentReturnPath } from '../../lib/portal/consent-return';

/** `/dong-y?goi=<package id>` asks the customer to agree to see skin photos and metrics. */
export default async function ConsentPage({
  searchParams,
}: {
  searchParams: Promise<{ goi?: string | string[] }>;
}) {
  const { goi } = await searchParams;
  return <ConsentScreen returnTo={consentReturnPath(goi)} />;
}
