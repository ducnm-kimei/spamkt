// S3-17j; US-INB-13; permissions.md §7.1 item 2f; invariants 2, 7: the quick reply settings calls
// (only through session.api()) and pure display helpers. Scope choices only hide options; the API
// checks tenant.settings (whole spa) and chat.assign (branch) on every write.
import { QUICK_REPLY_ERROR_CODES, API_ERROR_CODES } from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '../api/client';
import { useAuthSession } from '../auth/auth-provider';
import { can, type Me } from '../auth/use-me';

export const QUICK_REPLY_KEYS = { all: ['settings', 'quick-replies'] as const };

export type QuickReplyErrorKey =
  'conflict' | 'titleTaken' | 'limit' | 'gone' | 'forbidden' | 'invalid' | 'generic';

export function quickReplyErrorKey(error: unknown): QuickReplyErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  switch (error.code) {
    case QUICK_REPLY_ERROR_CODES.VERSION_CONFLICT:
      return 'conflict';
    case QUICK_REPLY_ERROR_CODES.QUICK_REPLY_TITLE_TAKEN:
      return 'titleTaken';
    case QUICK_REPLY_ERROR_CODES.QUICK_REPLY_LIMIT_REACHED:
      return 'limit';
  }
  if (error.status === 404) return 'gone';
  if (error.status === 403) return 'forbidden';
  if (error.status === 400 || error.code === API_ERROR_CODES.BAD_REQUEST) return 'invalid';
  return 'generic';
}

export interface ScopeOption {
  readonly branchId: string | null;
  readonly name: string | null;
}

/** Where the user may write, for display: the whole spa with tenant.settings, then the branches
 * covered by chat.assign. `name` is null for the whole spa (the panel supplies the label). */
export function scopeOptions(me: Me): ScopeOption[] {
  const assign = me.permissions['chat.assign'];
  const branches = me.branches
    .filter((b) => assign !== undefined && (assign.all || assign.branchIds.includes(b.id)))
    .map((b) => ({ branchId: b.id, name: b.name }));
  return can(me, 'tenant.settings') ? [{ branchId: null, name: null }, ...branches] : branches;
}

export function useQuickReplies() {
  const session = useAuthSession();
  return useQuery({
    queryKey: QUICK_REPLY_KEYS.all,
    queryFn: () => unwrap(session.api().GET('/quick-replies')),
  });
}

function useInvalidate() {
  const client = useQueryClient();
  return () => client.invalidateQueries({ queryKey: QUICK_REPLY_KEYS.all });
}

export function useCreateQuickReply() {
  const session = useAuthSession();
  return useMutation({
    mutationFn: (body: { branchId: string | null; title: string; body: string }) =>
      unwrap(session.api().POST('/quick-replies', { body })),
    onSuccess: useInvalidate(),
  });
}

export function useUpdateQuickReply() {
  const session = useAuthSession();
  return useMutation({
    mutationFn: ({ id, ...body }: { id: string; version: number; title?: string; body?: string }) =>
      unwrap(session.api().PATCH('/quick-replies/{id}', { params: { path: { id } }, body })),
    onSuccess: useInvalidate(),
  });
}

export function useDeleteQuickReply() {
  const session = useAuthSession();
  return useMutation({
    mutationFn: async (id: string) => {
      const { error, response } = await session
        .api()
        .DELETE('/quick-replies/{id}', { params: { path: { id } } });
      if (!response.ok) throw ApiError.fromResponse(response, error);
    },
    onSuccess: useInvalidate(),
  });
}
