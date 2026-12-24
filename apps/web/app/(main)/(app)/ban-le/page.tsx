'use client';
// S25-05h; invariant 2: the retail sale screen, shown only with customer.order (display only: the
// API checks the permission and scope on every call and answers 403 on its own).
import { ForbiddenPage } from '@/components/app/status-page';
import { RetailScreen } from '@/components/retail/retail-screen';
import { can, useMe } from '@/lib/auth/use-me';

export default function Page() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !can(me.data, 'customer.order')) return <ForbiddenPage />;
  return <RetailScreen me={me.data} />;
}
