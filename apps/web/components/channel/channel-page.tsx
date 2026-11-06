'use client';
// Cài đặt → Kênh Zalo (S2-16; US-CH-01, -04, -05, -06; wireframe channel-accounts.md). Everyone
// with channel.view sees the health board of the accounts the API scopes to them; the owner
// (channel.connect, display only: the API checks it) also gets the branch list and the actions.
// Without channel.view: the 403 page and no channel request at all.
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { can, useMe } from '@/lib/auth/use-me';
import { useChannelRealtime, useOwnerChannelData } from '@/lib/channel/queries';
import { BranchAccounts, branchRowsOf, useOwnerActions } from './branch-accounts';
import { HealthBoard } from './health-board';

export function ChannelPage() {
  const me = useMe();
  if (!me.data) return null;
  if (!can(me.data, 'channel.view')) return <ForbiddenPage />;
  return <ChannelScreen owner={can(me.data, 'channel.connect')} />;
}

function ChannelScreen({ owner }: Readonly<{ owner: boolean }>) {
  const t = useTranslations('channel');
  useChannelRealtime();
  const { branches, accounts } = useOwnerChannelData(owner);
  const actions = useOwnerActions();
  const rows = branches.data && accounts.data ? branchRowsOf(branches.data, accounts.data) : null;
  const rowOf = new Map(rows?.map((row) => [row.branch.id, row] as const));
  const retry = () => {
    if (branches.isError) void branches.refetch();
    if (accounts.isError) void accounts.refetch();
  };

  return (
    <main className="mx-auto flex max-w-5xl flex-col gap-6 px-4 py-6">
      <h1 className="text-2xl font-bold text-balance">{t('title')}</h1>
      <p role="note" className="rounded-lg border border-line bg-surface-raised p-4 text-sm">
        {t('notice')}
      </p>
      {owner ? (
        <BranchAccounts
          rows={rows}
          failed={branches.isError || accounts.isError}
          onRetry={retry}
          renderActions={actions.renderActions}
        />
      ) : null}
      <HealthBoard
        renderActions={
          owner
            ? (branchId) => {
                const row = rowOf.get(branchId);
                return row ? actions.renderActions(row) : null;
              }
            : undefined
        }
      />
      {owner ? actions.dialog : null}
    </main>
  );
}
