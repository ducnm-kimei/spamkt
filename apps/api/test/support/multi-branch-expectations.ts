// S15-12a: pure expectation table of the multi-branch chat world (multi-branch-world.ts). One
// queue (unassigned) 1-1 thread per account: P private to Q.1, S on Q.1 plus an optional Q.3 link,
// R private to Q.3. A branch-scoped role sees a thread when its branch is in the account's branch
// list (permissions.md §2, ADR 0003 M1); another tenant gets 404, a user without a role 403
// (invariant 2). No database, no production code.

export type MbRole =
  'owner' | 'managerQ1' | 'managerQ3' | 'saleQ1' | 'saleQ3' | 'otherTenant' | 'noRole';
export type MbAccount = 'P' | 'S' | 'R';
export type MbBranch = 'q1' | 'q3';

export interface MbChatExpectation {
  readonly visible: boolean;
  readonly detail: 200 | 403 | 404;
  /** null: not asserted (the caller has no list in this tenant). */
  readonly listed: boolean | null;
  /** null: not asserted (the caller has no socket in this tenant). */
  readonly realtime: boolean | null;
  /** Only claimed where S15-04a proved it (managerQ3 on a visible thread). */
  readonly pushAtLeastOne: boolean;
  readonly pushNone: boolean;
}

/** The branch list of an account; S gains Q.3 while linked. */
export function accountBranches(account: MbAccount, sLinkedQ3: boolean): readonly MbBranch[] {
  if (account === 'P') return ['q1'];
  if (account === 'R') return ['q3'];
  return sLinkedQ3 ? ['q1', 'q3'] : ['q1'];
}

const ROLE_BRANCH: Partial<Record<MbRole, MbBranch>> = {
  managerQ1: 'q1',
  saleQ1: 'q1',
  managerQ3: 'q3',
  saleQ3: 'q3',
};

function isVisible(role: MbRole, account: MbAccount, sLinkedQ3: boolean): boolean {
  if (role === 'owner') return true;
  const branch = ROLE_BRANCH[role];
  return branch !== undefined && accountBranches(account, sLinkedQ3).includes(branch);
}

export function expectedChat(
  role: MbRole,
  account: MbAccount,
  sLinkedQ3: boolean,
): MbChatExpectation {
  if (role === 'otherTenant' || role === 'noRole') {
    return {
      visible: false,
      detail: role === 'otherTenant' ? 404 : 403,
      listed: null,
      realtime: null,
      pushAtLeastOne: false,
      pushNone: true,
    };
  }
  const visible = isVisible(role, account, sLinkedQ3);
  return {
    visible,
    detail: visible ? 200 : 404,
    listed: visible,
    realtime: visible,
    pushAtLeastOne: role === 'managerQ3' && visible,
    pushNone: !visible,
  };
}

/** Expected status of a manual send on the thread; null = not asserted. */
export function expectedSend(
  role: MbRole,
  account: MbAccount,
  sLinkedQ3: boolean,
): 202 | 404 | null {
  if (role === 'owner') return 202;
  if (role === 'otherTenant') return 404;
  if (role === 'managerQ3' && !isVisible(role, account, sLinkedQ3)) return 404;
  return null;
}
