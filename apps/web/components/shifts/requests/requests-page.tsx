'use client';
import { utcMsToLocal } from '@spamkt/shared';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageHeading } from '@/components/ui/page-heading';
import { Tabs } from '@/components/ui/tabs';
import { can, useMe, type Me } from '@/lib/auth/use-me';
import { requestBranches } from '@/lib/shift/requests';
import { PendingTab } from './pending-tab';
import { SwapDialog, TimeOffDialog } from './request-dialogs';
import { RequestList } from './request-list';

export function RequestsPage() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !(can(me.data, 'shift.register') || can(me.data, 'shift.manage')))
    return <ForbiddenPage />;
  return <Requests me={me.data} />;
}

function Requests({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('shiftRequests');
  const branches = requestBranches(me);
  const [selected, setSelected] = useState(() => branches[0]?.id ?? '');
  const [tab, setTab] = useState<'mine' | 'pending'>('mine');
  const [dialog, setDialog] = useState<'timeOff' | 'swap' | null>(null);
  const [today] = useState(() => utcMsToLocal(Date.now()).date);
  const selectId = useId();
  const branchId = branches.some((branch) => branch.id === selected)
    ? selected
    : (branches[0]?.id ?? '');
  const canWrite = can(me, 'shift.register');
  const manage = me.permissions['shift.manage'];
  const canManage = Boolean(manage && (manage.all || manage.branchIds.includes(branchId)));
  const activeTab = canManage ? tab : 'mine';
  if (branches.length === 0) return <Notice>{t('noBranch')}</Notice>;
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <PageHeading
        title={t('title')}
        description={t('description')}
        actions={
          canWrite ? (
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => setDialog('timeOff')}>{t('requestTimeOff')}</Button>
              <Button variant="outline" onClick={() => setDialog('swap')}>
                {t('requestSwap')}
              </Button>
            </div>
          ) : null
        }
      />
      <div className="flex min-w-0 flex-col gap-2 sm:max-w-sm">
        <label htmlFor={selectId} className="text-sm font-medium">
          {t('branch')}
        </label>
        <select
          id={selectId}
          value={branchId}
          onChange={(event) => setSelected(event.target.value)}
          className="h-11 w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand"
        >
          {branches.map((branch) => (
            <option key={branch.id} value={branch.id}>
              {branch.name}
            </option>
          ))}
        </select>
      </div>
      {canWrite ? null : <Notice>{t('readOnly')}</Notice>}
      {canManage ? (
        <Tabs
          label={t('tabs.label')}
          value={activeTab}
          onChange={(value) => setTab(value === 'pending' ? 'pending' : 'mine')}
          items={[
            { value: 'mine', label: t('tabs.mine'), panelId: 'req-panel' },
            { value: 'pending', label: t('tabs.pending'), panelId: 'req-panel' },
          ]}
        />
      ) : null}
      <div id="req-panel" role="tabpanel" className="min-w-0">
        {activeTab === 'pending' ? (
          <PendingTab key={branchId} meId={me.user.id} branchId={branchId} today={today} />
        ) : (
          <RequestList key={branchId} userId={me.user.id} branchId={branchId} today={today} />
        )}
      </div>
      {dialog === 'timeOff' ? (
        <TimeOffDialog
          userId={me.user.id}
          branchId={branchId}
          today={today}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === 'swap' ? (
        <SwapDialog
          userId={me.user.id}
          branchId={branchId}
          today={today}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </div>
  );
}
