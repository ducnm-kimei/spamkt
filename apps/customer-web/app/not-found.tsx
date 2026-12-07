import Link from 'next/link';
import { CustomerShell } from '../components/customer-shell';
import { t } from '../lib/i18n';

export default function NotFound() {
  return (
    <CustomerShell title={t('notFound.title')}>
      <p>{t('notFound.body')}</p>
      <Link href="/">{t('notFound.back')}</Link>
    </CustomerShell>
  );
}
