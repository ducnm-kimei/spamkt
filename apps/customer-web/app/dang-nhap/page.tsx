import { AuthFlow } from '../../components/auth-flow';
import { CustomerShell } from '../../components/customer-shell';
import { t } from '../../lib/i18n';

export default function AuthPage() {
  return (
    <CustomerShell title={t('auth.title')}>
      <AuthFlow />
    </CustomerShell>
  );
}
