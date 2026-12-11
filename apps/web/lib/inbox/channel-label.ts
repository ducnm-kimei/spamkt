// S15-11c: a conversation belongs to a Zalo account, not to a branch (ADR 0003), so the inbox labels
// it with the account name. Names come from the one cached `/channel-accounts` list; without it
// (no permission, 403, still loading) the label falls back to the branch name of the status row.

interface NamedAccount {
  id: string;
  displayName: string | null;
}

export interface ChannelOption {
  channelAccountId: string;
  branchName: string;
}

/** channelAccountId -> trimmed account name (accounts without a name are left out). */
export function channelNameMap(accounts: readonly NamedAccount[] | undefined): Map<string, string> {
  const names = new Map<string, string>();
  for (const a of accounts ?? []) {
    const name = a.displayName?.trim();
    if (name) names.set(a.id, name);
  }
  return names;
}

/** Account name, else the branch name. */
export function channelLabelOf(
  names: ReadonlyMap<string, string>,
  channelAccountId: string,
  branchName: string,
): string {
  return names.get(channelAccountId) ?? branchName;
}

/** Filter options: the label, plus the branch in parentheses when two options share a label. */
export function channelFilterOptions(
  names: ReadonlyMap<string, string>,
  accounts: readonly ChannelOption[],
): { channelAccountId: string; label: string }[] {
  const base = accounts.map((a) => ({
    channelAccountId: a.channelAccountId,
    label: channelLabelOf(names, a.channelAccountId, a.branchName),
    branchName: a.branchName,
  }));
  const seen = new Map<string, number>();
  for (const o of base) seen.set(o.label, (seen.get(o.label) ?? 0) + 1);
  return base.map((o) => ({
    channelAccountId: o.channelAccountId,
    label: (seen.get(o.label) ?? 0) > 1 ? `${o.label} (${o.branchName})` : o.label,
  }));
}
