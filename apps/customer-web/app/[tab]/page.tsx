import { notFound } from 'next/navigation';
import { CustomerShell, UnavailableNotice } from '../../components/customer-shell';
import { t } from '../../lib/i18n';
import { TAB_SEGMENTS, TABS } from '../../lib/tabs';

export const dynamicParams = false;

export function generateStaticParams() {
  return TAB_SEGMENTS.map((tab) => ({ tab }));
}

export default async function TabPage({ params }: { params: Promise<{ tab: string }> }) {
  const { tab } = await params;
  const selected = TABS.find((item) => item.segment === tab);
  if (!selected) notFound();

  return (
    <CustomerShell title={t(selected.labelKey)}>
      <UnavailableNotice />
    </CustomerShell>
  );
}
