'use client';
// The owner's list of branches and their Zalo accounts (wireframe channel-accounts.md, desktop;
// notes 2, 3). One row per active branch; a branch without an active account (never connected, or
// removed) reads "○ Chưa kết nối". The actions (connect, rescan, remove) are drawn by the caller
// through `renderActions`, so the desktop rows and the mobile cards share one set of dialogs.
// Display only: the API checks channel.connect on every action (invariant 3).
import { useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { sessionStateKey, stateGlyph } from '@/lib/channel/labels';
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

export function BranchAccounts({
  rows,
  failed,
  onRetry,
  renderActions,
}: Readonly<{
  /** null while loading. */
  rows: readonly BranchRow[] | null;
  failed: boolean;
  onRetry: () => void;
  renderActions?: (row: BranchRow) => ReactNode;
}>) {
  const t = useTranslations('channel');
  const headingId = useId();
  const state = (account: ChannelAccount | null) => (
    <span className="whitespace-nowrap">
      <span aria-hidden="true">{stateGlyph(account?.sessionState ?? null)}</span>{' '}
      <span>{account ? t(sessionStateKey(account.sessionState)) : t('state.notConnected')}</span>
    </span>
  );
  const unconnected = rows?.filter((row) => row.account === null) ?? [];

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <h2 id={headingId} className="text-lg font-semibold">
        {t('accounts.title')}
      </h2>
      {rows === null && !failed ? (
        <p role="status" className="text-sm text-ink-muted">
          {t('loading')}
        </p>
      ) : null}
      {failed ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-sm font-medium">
            {t('loadError')}
          </p>
          <Button variant="outline" size="sm" onClick={onRetry}>
            {t('retry')}
          </Button>
        </div>
      ) : null}
      {rows && rows.length > 0 ? (
        <>
          <div className="hidden sm:block">
            <Table aria-label={t('accounts.title')}>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('accounts.branch')}</TableHead>
                  <TableHead>{t('accounts.account')}</TableHead>
                  <TableHead>{t('accounts.state')}</TableHead>
                  {renderActions ? <TableHead>{t('accounts.actions')}</TableHead> : null}
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <TableRow key={row.branch.id}>
                    <TableHead scope="row" className="font-medium text-ink">
                      {row.branch.name}
                    </TableHead>
                    <TableCell>{row.account?.displayName ?? t('none')}</TableCell>
                    <TableCell>{state(row.account)}</TableCell>
                    {renderActions ? <TableCell>{renderActions(row)}</TableCell> : null}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          {/* Below `sm` the health cards cover connected branches; only the others are listed. */}
          {unconnected.length > 0 ? (
            <ul
              aria-label={t('accounts.unconnected')}
              className="flex flex-col divide-y divide-line rounded-lg border border-line bg-surface-raised sm:hidden"
            >
              {unconnected.map((row) => (
                <li
                  key={row.branch.id}
                  className="flex flex-wrap items-center justify-between gap-2 p-4 text-sm"
                >
                  <span className="flex flex-col gap-1">
                    <span className="font-medium">{row.branch.name}</span>
                    {state(null)}
                  </span>
                  {renderActions?.(row)}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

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
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          aria-label={t('rescan.buttonLabel', { branch: branch.name })}
          onClick={() => setOpen({ kind: 'rescan', account, branchName: branch.name })}
        >
          {t('rescan.button')}
        </Button>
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
