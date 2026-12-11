import type { SessionState } from '@spamkt/shared';
import type { BranchRow } from '@/components/channel/branch-accounts';
import type { ChannelHealthRow } from './queries';

export interface ChannelCard {
  key: string;
  branchName: string;
  account: { id: string; displayName: string | null } | null;
  sessionState: SessionState | null;
  unconfirmed: boolean;
  health: ChannelHealthRow | null;
  row: BranchRow | null;
}

/** Preserve the API order and match health by account id, never by branch name. */
export function channelCardsOf(
  input:
    | { owner: true; rows: readonly BranchRow[]; health: readonly ChannelHealthRow[] }
    | { owner: false; health: readonly ChannelHealthRow[] },
): ChannelCard[] {
  if (!input.owner) {
    return input.health.map((health) => ({
      key: health.id,
      branchName: health.branchName,
      account: { id: health.id, displayName: health.displayName },
      sessionState: health.sessionState,
      unconfirmed: health.unconfirmed,
      health,
      row: null,
    }));
  }
  return input.rows.map((row) => {
    const health = row.account
      ? (input.health.find((item) => item.id === row.account?.id) ?? null)
      : null;
    return {
      // A branch may hold two rows (an extra linked account, branchRowsOf): key by both ids.
      key: row.account ? `${row.branch.id}/${row.account.id}` : row.branch.id,
      branchName: row.branch.name,
      account: row.account ? { id: row.account.id, displayName: row.account.displayName } : null,
      sessionState: health?.sessionState ?? row.account?.sessionState ?? null,
      unconfirmed: health?.unconfirmed ?? false,
      health,
      row,
    };
  });
}
