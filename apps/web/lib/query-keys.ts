// Query-key convention for business data (TanStack Query). Every key starts with the scope it was
// fetched for, so a cache entry is never shown to another tenant, another user or under another
// branch filter, and a session change can drop one identity's entries by prefix
// (queryClient.removeQueries({ queryKey: identityQueryKey(scope) })). The branch is a display
// filter only: the server still checks permission and scope on every request (CLAUDE.md invariant 2).

/** Who a query is fetched for. `branchId` null: every branch the user may see. */
export interface QueryScope {
  readonly tenantId: string;
  readonly userId: string;
  readonly branchId: string | null;
}

const ALL_BRANCHES = '*';

/** Prefix of every key fetched for this tenant and user, whatever the branch filter. */
export const identityQueryKey = ({ tenantId, userId }: Pick<QueryScope, 'tenantId' | 'userId'>) =>
  ['tenant', tenantId, 'user', userId] as const;

/** Key of one business query: the scope, then the operation and its parameters. */
export const scopedQueryKey = <const Rest extends readonly unknown[]>(
  scope: QueryScope,
  ...rest: Rest
) => [...identityQueryKey(scope), 'branch', scope.branchId ?? ALL_BRANCHES, ...rest] as const;
