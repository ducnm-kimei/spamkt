'use client';
// The owner's list of branches and their Zalo accounts (wireframe channel-accounts.md, desktop;
// notes 2, 3). One row per active branch; a branch without an active account (never connected, or
// removed) reads "○ Chưa kết nối". The actions (connect, rescan, remove) are drawn by the caller
// through `renderActions`, so the desktop rows and the mobile cards share one set of dialogs.
// Display only: the API checks channel.connect on every action (invariant 3).
import { useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import type { ChannelAccount } from '@/lib/channel/queries';
import { ConnectDialog } from './connect-dialog';
import { RemoveDialog } from './remove-dialog';
import { RescanDialog } from './rescan-dialog';

export interface BranchRow {
  branch: { id: string; name: string };
  account: ChannelAccount | null;
}

/** One row per branch, in the branch list's order, with its active account if any. */
export const branchRowsOf = (
  branches: readonly { id: string; name: string }[],
  accounts: readonly ChannelAccount[],
): BranchRow[] =>
  branches.map((branch) => ({
    branch,
    account: accounts.find((account) => account.branchId === branch.id) ?? null,
  }));

type OwnerDialog =
  | { kind: 'connect'; branch: BranchRow['branch'] }
  | { kind: 'rescan'; account: ChannelAccount; branchName: string }
  | { kind: 'remove'; accountId: string; branchName: string };

/**
 * The owner's buttons for a row, and the one dialog they open. The same `renderActions` serves the
 * desktop rows and the mobile cards, so there is a single dialog whichever was pressed.
 */
export function useOwnerActions(): {
  renderActions: (row: BranchRow) => ReactNode;
  dialog: ReactNode;
} {
  const t = useTranslations('channel');
  const [open, setOpen] = useState<OwnerDialog | null>(null);
  const close = () => setOpen(null);

  const renderActions = ({ branch, account }: BranchRow): ReactNode =>
    account === null ? (
      <Button
        size="sm"
        aria-label={t('connect.buttonLabel', { branch: branch.name })}
        onClick={() => setOpen({ kind: 'connect', branch })}
      >
        {t('connect.button')}
      </Button>
    ) : (
      <div className="flex flex-wrap items-center gap-2">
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
      </div>
    );

  let dialog: ReactNode = null;
  if (open?.kind === 'connect') {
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
  } else if (open?.kind === 'remove') {
    dialog = (
      <RemoveDialog accountId={open.accountId} branchName={open.branchName} open onClose={close} />
    );
  }
  return { renderActions, dialog };
}
