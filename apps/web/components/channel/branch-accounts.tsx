'use client';
// The channel.connect holder's list of branches and their Zalo accounts (wireframe
// channel-accounts.md, desktop; notes 2, 3): the owner, or a Quản lý for the branches they hold
// (S15-03c). One row per active branch, with an account of its branch list (ADR 0003 M1), not only
// the account created there: a branch served by a shared account must not read "○ Chưa kết nối"
// and offer to connect a second Zalo. A branch without any linked active account (never connected,
// or removed) reads "○ Chưa kết nối". The actions (connect, rescan, remove) are drawn by the caller
// through `renderActions`, so the desktop rows and the mobile cards share one set of dialogs.
// Display only: the API checks channel.connect and its scope on every action (invariant 3).
import { useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import type { ChannelAccount, ChannelBranchLinks } from '@/lib/channel/queries';
import { BranchZaloPicker } from './branch-zalo-picker';
import { ConnectDialog } from './connect-dialog';
import { RemoveDialog } from './remove-dialog';
import { RescanDialog } from './rescan-dialog';
import { SyncDialog } from './sync-dialog';

export interface BranchRow {
  branch: { id: string; name: string };
  account: ChannelAccount | null;
}

/**
 * One row per branch, in the branch list's order, with an active account linked to it if any: the
 * account created at the branch first, then the branch's default, then the API order. An account
 * without a branch-links entry counts as linked to its home branch only. An account that no row
 * picked (a branch with two accounts) gets its own row under the first branch it is linked to, so
 * no visible account drops off the board.
 */
export const branchRowsOf = (
  branches: readonly { id: string; name: string }[],
  accounts: readonly ChannelAccount[],
  links: readonly ChannelBranchLinks[] = [],
): BranchRow[] => {
  const linksOf = new Map(links.map((item) => [item.channelAccountId, item.branches]));
  const linkOf = (account: ChannelAccount, branchId: string) => {
    const list = linksOf.get(account.id);
    if (list === undefined) return account.branchId === branchId ? { isDefault: false } : null;
    return list.find((link) => link.branchId === branchId) ?? null;
  };
  const rank = (account: ChannelAccount, branchId: string) =>
    account.branchId === branchId ? 0 : linkOf(account, branchId)?.isDefault ? 1 : 2;
  const placed = new Set<string>();
  const rows: BranchRow[] = branches.map((branch) => {
    const linked = accounts
      .filter((account) => linkOf(account, branch.id) !== null)
      .sort((a, b) => rank(a, branch.id) - rank(b, branch.id));
    const account = linked[0] ?? null;
    if (account) placed.add(account.id);
    return { branch, account };
  });
  for (const account of accounts) {
    if (placed.has(account.id)) continue;
    const branch = branches.find((item) => linkOf(account, item.id) !== null);
    if (branch) rows.push({ branch, account });
  }
  return rows;
};

type OwnerDialog =
  | { kind: 'connect'; branch: BranchRow['branch'] }
  | { kind: 'pick'; branch: BranchRow['branch'] }
  | { kind: 'rescan'; account: ChannelAccount; branchName: string }
  | { kind: 'sync'; account: ChannelAccount; branchName: string }
  | { kind: 'remove'; accountId: string; branchName: string };

/**
 * The owner's buttons for a row, and the one dialog they open. The same `renderActions` serves the
 * desktop rows and the mobile cards, so there is a single dialog whichever was pressed.
 */
export function useOwnerActions(
  accounts: readonly ChannelAccount[] = [],
  links: readonly ChannelBranchLinks[] = [],
): {
  renderActions: (row: BranchRow) => ReactNode;
  dialog: ReactNode;
} {
  const t = useTranslations('channel');
  const [open, setOpen] = useState<OwnerDialog | null>(null);
  const close = () => setOpen(null);

  const renderActions = ({ branch, account }: BranchRow): ReactNode => (
    <div className="flex flex-wrap items-center gap-2">
      {account === null ? (
        <Button
          size="sm"
          aria-label={t('connect.buttonLabel', { branch: branch.name })}
          onClick={() => setOpen({ kind: 'connect', branch })}
        >
          {t('connect.button')}
        </Button>
      ) : (
        <>
          {/* The gateway ignores a rescan of a blocked account: support has to step in. */}
          {account.sessionState === 'blocked' ? (
            <span className="text-ink-muted">{t('accounts.blockedHint')}</span>
          ) : (
            <Button
              variant="outline"
              size="sm"
              aria-label={t('rescan.buttonLabel', { branch: branch.name })}
              onClick={() => setOpen({ kind: 'rescan', account, branchName: branch.name })}
            >
              {t('rescan.button')}
            </Button>
          )}
          {account.sessionState === 'connected' ? (
            <Button
              variant="outline"
              size="sm"
              aria-label={t('sync.buttonLabel', { branch: branch.name })}
              onClick={() => setOpen({ kind: 'sync', account, branchName: branch.name })}
            >
              {t('sync.button')}
            </Button>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            aria-label={t('remove.buttonLabel', { branch: branch.name })}
            onClick={() =>
              setOpen({ kind: 'remove', accountId: account.id, branchName: branch.name })
            }
          >
            {t('remove.button')}
          </Button>
        </>
      )}
      <Button
        variant="outline"
        size="sm"
        aria-label={t('branchPicker.buttonLabel', { branch: branch.name })}
        onClick={() => setOpen({ kind: 'pick', branch })}
      >
        {t('branchPicker.button')}
      </Button>
    </div>
  );

  let dialog: ReactNode = null;
  if (open?.kind === 'pick') {
    dialog = (
      <BranchZaloPicker
        key={open.branch.id}
        branch={open.branch}
        accounts={accounts}
        links={links}
        open
        onClose={close}
      />
    );
  } else if (open?.kind === 'connect') {
    dialog = <ConnectDialog branch={open.branch} open onClose={close} />;
  } else if (open?.kind === 'rescan') {
    const { account, branchName } = open;
    dialog = (
      <RescanDialog
        account={account}
        branchName={branchName}
        open
        onClose={close}
        onRemove={() => setOpen({ kind: 'remove', accountId: account.id, branchName })}
      />
    );
  } else if (open?.kind === 'sync') {
    dialog = (
      <SyncDialog account={open.account} branchName={open.branchName} open onClose={close} />
    );
  } else if (open?.kind === 'remove') {
    dialog = (
      <RemoveDialog accountId={open.accountId} branchName={open.branchName} open onClose={close} />
    );
  }
  return { renderActions, dialog };
}
