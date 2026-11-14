'use client';
// S3-18a; US-CUS-01; brainstorm §3.1; invariant 2: the customer list, shown only with
// customer.view (display only: the API scopes the list and answers 403 on its own).
import { ForbiddenPage } from '@/components/app/status-page';
import { CustomerList } from '@/components/customers/customer-list';
import { can, useMe } from '@/lib/auth/use-me';

export default function Page() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !can(me.data, 'customer.view')) return <ForbiddenPage />;
  return <CustomerList me={me.data} />;
}
