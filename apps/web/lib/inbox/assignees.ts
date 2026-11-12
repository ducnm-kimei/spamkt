'use client';
// S3-17g; US-INB-10, US-INB-13; brainstorm §3.7; invariants 2, 6: the assignees of the open
// conversation's customer, read from GET /conversations/{id}/assignees (the API scopes it) and the
// pure rules of the queue hint. Only ids, names and kinds: no message text is kept here.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { INBOX_KEYS } from './queries';

export const ASSIGNEE_KEYS = {
  list: (id: string) => ['inbox', 'assignees', id] as const,
  candidates: (id: string, q: string) => ['inbox', 'assignee-candidates', id, q] as const,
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

// S3-17h; US-INB-10; brainstorm §3.8; invariants 2, 3: the manager's editing. The picker lists only
// the server's candidates (a suggestion; the write checks again); ids and names, no message text.
export type AssigneeKind = 'sale' | 'technician' | 'doctor';
export type AssigneeErrorKey =
  'notEligible' | 'exists' | 'merged' | 'changed' | 'forbidden' | 'generic';

/** The message key (inbox.assignee.errors.*) of a failed write. */
export function assigneeErrorKey(error: unknown): AssigneeErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  const code = String(error.code);
  if (error.status === 422) return 'notEligible';
  if (error.status === 409 && code === 'ASSIGNEE_EXISTS') return 'exists';
  if (error.status === 409 && code === 'CUSTOMER_MERGED') return 'merged';
  if (error.status === 404) return 'changed';
  if (error.status === 403) return 'forbidden';
  return 'generic';
}

/** `query` is already debounced by the caller; `enabled` false makes no request. */
export function useAssigneeCandidates(id: string, query: string, enabled: boolean) {
  const session = useAuthSession();
  const q = query.trim();
  return useQuery({
    queryKey: ASSIGNEE_KEYS.candidates(id, q),
    queryFn: () =>
      unwrap(
        session.api().GET('/conversations/{id}/assignees/candidates', {
          params: { path: { id }, query: q ? { q } : {} },
        }),
      ),
    enabled,
    staleTime: 10_000,
  });
}

/** After a write: the assignee list, the detail and the conversation lists read again. */
function useReloadAfterWrite(id: string) {
  const client = useQueryClient();
  return () =>
    Promise.all([
      client.invalidateQueries({ queryKey: ASSIGNEE_KEYS.list(id) }),
      client.invalidateQueries({ queryKey: INBOX_KEYS.conversation(id) }),
      client.invalidateQueries({ queryKey: ['inbox', 'list'] }),
    ]);
}

export function useAddAssignee(id: string) {
  const session = useAuthSession();
  const reload = useReloadAfterWrite(id);
  return useMutation({
    mutationFn: (body: { userId: string; kind: AssigneeKind }) =>
      unwrap(
        session.api().POST('/conversations/{id}/assignees', { params: { path: { id } }, body }),
      ),
    onSuccess: reload,
  });
}

export function useRemoveAssignee(id: string) {
  const session = useAuthSession();
  const reload = useReloadAfterWrite(id);
  return useMutation({
    mutationFn: async (userId: string) => {
      const { response, error } = await session
        .api()
        .DELETE('/conversations/{id}/assignees/{userId}', { params: { path: { id, userId } } });
      if (!response.ok) throw ApiError.fromResponse(response, error);
    },
    onSuccess: reload,
  });
}

export function useTransferAssignee(id: string) {
  const session = useAuthSession();
  const reload = useReloadAfterWrite(id);
  return useMutation({
    mutationFn: (input: { userId: string; toUserId: string }) =>
      unwrap(
        session.api().POST('/conversations/{id}/assignees/{userId}/transfer', {
          params: { path: { id, userId: input.userId } },
          body: { toUserId: input.toUserId },
        }),
      ),
    onSuccess: reload,
  });
}
