'use client';
// Plans a Super Admin can pick: GET /platform/plans (active plans with their default quotas).
import { useQuery } from '@tanstack/react-query';
import { unwrap } from '../api/client';
import type { components } from '../api/schema';
import { useAuthSession } from '../auth/auth-provider';

export type PlanOption = components['schemas']['PlatformPlanDto'];

export function usePlanOptions(): { plans: PlanOption[]; ready: boolean } {
  const session = useAuthSession();
  const list = useQuery({
    queryKey: ['platform', 'plans'],
    queryFn: () => unwrap(session.api().GET('/platform/plans')),
    staleTime: 5 * 60_000,
  });
  return { plans: list.data?.items ?? [], ready: !list.isPending };
}

/** How a plan reads in a <select>: name, code, and the price note when there is one. */
export const planLabel = (p: Pick<PlanOption, 'name' | 'code' | 'priceNote'>): string =>
  `${p.name} (${p.code})${p.priceNote ? ` · ${p.priceNote}` : ''}`;
