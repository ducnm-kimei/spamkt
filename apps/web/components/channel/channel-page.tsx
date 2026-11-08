'use client';
// Cài đặt → Kênh Zalo (S2-16; US-CH-01, -04, -05, -06; wireframe channel-accounts.md). Everyone
// with channel.view sees the health board of the accounts the API scopes to them; the owner
// (channel.connect, display only: the API checks it) also gets the branch list and the actions.
// Without channel.view: the 403 page and no channel request at all.
import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { SettingsFrame } from '@/components/settings/settings-frame';
import { can, useMe, type Me } from '@/lib/auth/use-me';
import { useChannelRealtime, useOwnerChannelData } from '@/lib/channel/queries';
import { BranchAccounts, branchRowsOf, useOwnerActions } from './branch-accounts';
import { HealthBoard } from './health-board';

export function ChannelPage() {
  const me = useMe();
  if (!me.data) return null;
  if (!can(me.data, 'channel.view')) return <ForbiddenPage />;
  return <ChannelScreen me={me.data} owner={can(me.data, 'channel.connect')} />;
}

function ChannelScreen({ me, owner }: Readonly<{ me: Me; owner: boolean }>) {
  const t = useTranslations('channel');
  useChannelRealtime();
  const { branches, accounts } = useOwnerChannelData(owner);
  const actions = useOwnerActions();
  const rows = branches.data && accounts.data ? branchRowsOf(branches.data, accounts.data) : null;
  const retry = () => {
    if (branches.isError) void branches.refetch();
    if (accounts.isError) void accounts.refetch();
  };

  return (
    <SettingsFrame me={me} current="/cai-dat/kenh-zalo">
      <p role="note" className="rounded-lg border border-line bg-surface-raised p-4 text-sm">
        {t('notice')}{' '}
        <Link
          href="/cai-dat/kenh-zalo/huong-dan"
          aria-label={t('noticeMoreLabel')}
          className="text-brand underline-offset-4 hover:underline"
        >
          {t('noticeMore')}
        </Link>
      </p>
      {owner ? (
        <BranchAccounts
          rows={rows}
          failed={branches.isError || accounts.isError}
          onRetry={retry}
          renderActions={actions.renderActions}
        />
      ) : null}
      <HealthBoard />
      {owner ? actions.dialog : null}
    </SettingsFrame>
  );
}
