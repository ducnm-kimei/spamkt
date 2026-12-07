import { CustomerShell, UnavailableNotice } from '../components/customer-shell';
import { t } from '../lib/i18n';

export default function Home() {
  return (
    <CustomerShell title={t('tabs.home')}>
      <UnavailableNotice />
    </CustomerShell>
  );
}
