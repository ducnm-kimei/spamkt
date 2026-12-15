'use client';
// S3-17g; US-INB-13; brainstorm §3.7; invariants 2, 6, 7: the quick replies for the open
// conversation. The API renders the variables and masks phones; the client only lists, searches
// by title and inserts the text it was given (it never fills a variable or decides on a phone).
import type { ConversationQuickReply } from '@spamkt/shared';
import { useQuery } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';

export const QUICK_REPLY_KEYS = {
  forConversation: (id: string) => ['inbox', 'quick-replies', id] as const,
} as const;

/** Asked only when the picker opens (`enabled`); read again each time it opens. */
export function useConversationQuickReplies(id: string, enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: QUICK_REPLY_KEYS.forConversation(id),
    queryFn: () =>
      unwrap(session.api().GET('/conversations/{id}/quick-replies', { params: { path: { id } } })),
    enabled,
    staleTime: 0,
  });
}

const plain = (s: string) =>
  s.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();

/** By title; no accents, no case. A blank query keeps everything. */
export function filterQuickReplies<T extends { title: string }>(
  items: readonly T[],
  query: string,
): T[] {
  const wanted = plain(query.trim());
  if (wanted === '') return [...items];
  return items.filter((item) => plain(item.title).includes(wanted));
}

export interface QuickReplyGroup<T> {
  /** 'all' for the whole spa, else the branch id (a stable React key). */
  key: string;
  /** null: the whole spa. */
  branchName: string | null;
  items: T[];
}

/** S15-04c: "Toàn spa" first, then one group per branch of the Zalo account's list, by label
 * (Vietnamese order) then branch id; a group's label is its `branchName`, else
 * `fallbackBranchName`. Items keep the server order; an empty group is left out. */
export function groupQuickReplies<
  T extends Pick<ConversationQuickReply, 'branchId' | 'branchName'>,
>(items: readonly T[], fallbackBranchName: string): QuickReplyGroup<T>[] {
  const whole = items.filter((i) => i.branchId === null);
  const byBranch = new Map<string, QuickReplyGroup<T>>();
  for (const item of items) {
    if (item.branchId === null) continue;
    let group = byBranch.get(item.branchId);
    if (group === undefined) {
      group = { key: item.branchId, branchName: item.branchName ?? fallbackBranchName, items: [] };
      byBranch.set(item.branchId, group);
    }
    group.items.push(item);
  }
  const branches = [...byBranch.values()].sort(
    (a, b) =>
      (a.branchName ?? '').localeCompare(b.branchName ?? '', 'vi') ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
  return [
    ...(whole.length > 0 ? [{ key: 'all', branchName: null, items: whole }] : []),
    ...branches,
  ];
}
