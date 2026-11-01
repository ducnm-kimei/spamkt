// The branch the user works in, remembered on this device (US-TEN-10). A display filter only: the
// API checks permission and scope on every request (CLAUDE.md invariant 2), so a stale or forged
// value here can never widen access. The key includes the user id: two staff sharing a device (or
// one staff in two tenants, different ids) do not inherit each other's choice.
export interface BranchRef {
  readonly id: string;
  readonly name: string;
}

/** null: every branch the user may see. */
export type BranchChoice = string | null;

const keyOf = (userId: string) => `spamkt.branch.${userId}`;
/** Stored value for "all branches". */
const ALL = '*';

type Store = Pick<Storage, 'getItem' | 'setItem'>;

function browserStore(): Store | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null; // storage blocked (private mode, policy)
  }
}

/**
 * The branch to start with: the remembered one if the user still has it; otherwise the only branch
 * they have; otherwise all of them (null).
 */
export function resolveBranch(
  userId: string,
  branches: readonly BranchRef[],
  store: Store | null = browserStore(),
): BranchChoice {
  if (branches.length === 1) return branches[0]!.id;
  let stored: string | null = null;
  try {
    stored = store?.getItem(keyOf(userId)) ?? null;
  } catch {
    stored = null;
  }
  return stored !== null && stored !== ALL && branches.some((b) => b.id === stored) ? stored : null;
}

export function rememberBranch(
  userId: string,
  choice: BranchChoice,
  store: Store | null = browserStore(),
): void {
  try {
    store?.setItem(keyOf(userId), choice ?? ALL);
  } catch {
    // The choice just is not remembered.
  }
}

/**
 * The choice to show for the CURRENT list of branches: "all" stays all while there is something to
 * choose from, a single branch is that branch, and a chosen branch the user no longer has (removed
 * from their roles, archived) falls back to the first one they do have.
 */
export function reconcileBranch(
  choice: BranchChoice,
  branches: readonly BranchRef[],
): BranchChoice {
  if (branches.length === 0) return null;
  if (branches.length === 1) return branches[0]!.id;
  if (choice === null) return null;
  return branches.some((b) => b.id === choice) ? choice : branches[0]!.id;
}
