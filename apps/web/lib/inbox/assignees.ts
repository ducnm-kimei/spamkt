'use client';
// S3-17g; US-INB-10, US-INB-13; brainstorm §3.7; invariants 2, 6: the assignees of the open
// conversation's customer, read from GET /conversations/{id}/assignees (the API scopes it) and the
// pure rules of the queue hint. Only ids, names and kinds: no message text is kept here.
import { useQuery } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';

export const ASSIGNEE_KEYS = {
  list: (id: string) => ['inbox', 'assignees', id] as const,
} as const;

interface AssigneeLike {
  userId: string;
  kind: string;
}

/** `enabled` false (a group thread, say) makes no request. */
export function useAssignees(id: string, enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: ASSIGNEE_KEYS.list(id),
    queryFn: () =>
      unwrap(session.api().GET('/conversations/{id}/assignees', { params: { path: { id } } })),
    enabled,
    staleTime: 10_000,
  });
}

/** In the queue: nobody is the customer's sale yet (a technician or doctor does not take it). */
export const inQueue = (list: readonly AssigneeLike[]): boolean =>
  !list.some((a) => a.kind === 'sale');

/**
 * What a first reply did, from the assignee lists before and after the send. `before` outside the
 * queue, or still in the queue after: null. A sale who is me: won; another sale: lost.
 */
export function queueOutcome(
  before: readonly AssigneeLike[],
  after: readonly AssigneeLike[],
  meId: string,
): 'won' | 'lost' | null {
  if (!inQueue(before)) return null;
  const sale = after.find((a) => a.kind === 'sale');
  if (!sale) return null;
  return sale.userId === meId ? 'won' : 'lost';
}
