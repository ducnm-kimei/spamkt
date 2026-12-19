import { notFound } from 'next/navigation';
import { AccountTab } from '../../components/account-tab';
import { AppointmentsTab } from '../../components/appointments-tab';
import { CustomerShell } from '../../components/customer-shell';
import { OrdersTab } from '../../components/orders-tab';
import { TreatmentsTab } from '../../components/treatments-tab';
import { t } from '../../lib/i18n';
import { ALL_TABS, TAB_SEGMENTS } from '../../lib/tabs';

export const dynamicParams = false;

export function generateStaticParams() {
  return TAB_SEGMENTS.map((tab) => ({ tab }));
}

export default async function TabPage({ params }: { params: Promise<{ tab: string }> }) {
  const { tab } = await params;
  const selected = ALL_TABS.find((item) => item.segment === tab);
  if (!selected || selected.segment === null) notFound();

  return (
    <CustomerShell title={t(selected.labelKey)}>
      {selected.segment === 'don-hang' ? (
        <OrdersTab />
      ) : selected.segment === 'lich-hen' ? (
        <AppointmentsTab />
      ) : selected.segment === 'tai-khoan' ? (
        <AccountTab />
      ) : (
        <TreatmentsTab />
      )}
    </CustomerShell>
  );
}
