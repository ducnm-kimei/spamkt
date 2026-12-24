import { TermsView } from '../../components/auth-form-step';
import { CustomerShell } from '../../components/customer-shell';
import { t } from '../../lib/i18n';

export default function TermsPage() {
  return (
    <CustomerShell title={t('terms.title')}>
      <TermsView />
    </CustomerShell>
  );
}
