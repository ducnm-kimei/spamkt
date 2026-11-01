'use client';
// Plans a Super Admin can pick. The API has no plan-list endpoint yet (needed for the create form),
// so the choices are the plans that existing tenants already use, read from the tenant list.
import { useQuery } from '@tanstack/react-query';
import { unwrap } from '../api/client';
import { useAuthSession } from '../auth/auth-provider';

export interface PlanOption {
  readonly id: string;
  readonly code: string;
}

export function usePlanOptions(): { plans: PlanOption[]; ready: boolean } {
  const session = useAuthSession();
  const list = useQuery({
    queryKey: ['platform', 'plans'],
    queryFn: () =>
      unwrap(session.api().GET('/platform/tenants', { params: { query: { limit: 100 } } })),
  });
  const byId = new Map<string, PlanOption>();
  for (const t of list.data?.items ?? []) {
    if (t.subscription)
      byId.set(t.subscription.planId, { id: t.subscription.planId, code: t.subscription.planCode });
  }
  return { plans: [...byId.values()], ready: !list.isPending };
}
