'use client';
// S25-05h: the retail sale screen: a page-local branch, the sale panel and the recent orders. Both
// tab panels stay mounted so the cart survives a tab switch; changing branch remounts the sale.
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { SELECT_CLASS } from '@/components/customers/custom-field-input';
import { Notice } from '@/components/ui/notice';
import { PageHeading } from '@/components/ui/page-heading';
import { Tabs } from '@/components/ui/tabs';
import { resolveBranch } from '@/lib/auth/branch-selection';
import type { Me } from '@/lib/auth/use-me';
import { RecentOrders } from './recent-orders';
import { SalePanel } from './sale-panel';

type Tab = 'sale' | 'recent';

export function RetailScreen({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('retail.screen');
  const ids = { branch: useId(), hint: useId(), sale: useId(), recent: useId() };
  const [chosen, setChosen] = useState<string | null>(
    () => resolveBranch(me.user.id, me.branches) ?? me.branches[0]?.id ?? null,
  );
  const [tab, setTab] = useState<Tab>('sale');
  const branchId = me.branches.find((b) => b.id === chosen)?.id ?? me.branches[0]?.id ?? null;
  const single = me.branches.length === 1 ? me.branches[0]! : null;

  return (
    <div className="flex flex-col gap-4">
      <PageHeading title={t('title')} />
      {branchId === null ? (
        <Notice tone="warning">{t('noBranch')}</Notice>
      ) : (
        <>
          {single ? (
            <p className="text-sm text-ink-muted">
              {t('branch')}: <span className="font-medium text-ink">{single.name}</span>
            </p>
          ) : (
            <div className="flex max-w-xs flex-col gap-1">
              <label htmlFor={ids.branch} className="text-sm font-medium">
                {t('branch')}
              </label>
              <select
                id={ids.branch}
                className={SELECT_CLASS}
                aria-describedby={ids.hint}
                value={branchId}
                onChange={(e) => setChosen(e.target.value)}
              >
                {me.branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
              <p id={ids.hint} className="text-xs text-ink-muted">
                {t('branchHint')}
              </p>
            </div>
          )}
          <Tabs
            label={t('tabs')}
            value={tab}
            onChange={(value) => setTab(value as Tab)}
            items={[
              { value: 'sale', label: t('sale'), panelId: ids.sale },
              { value: 'recent', label: t('recent'), panelId: ids.recent },
            ]}
          />
          <div id={ids.sale} role="tabpanel" aria-label={t('sale')} hidden={tab !== 'sale'}>
            <SalePanel
              key={branchId}
              me={me}
              branchId={branchId}
              onShowRecent={() => setTab('recent')}
              active={tab === 'sale'}
            />
          </div>
          <div id={ids.recent} role="tabpanel" aria-label={t('recent')} hidden={tab !== 'recent'}>
            <RecentOrders key={branchId} me={me} branchId={branchId} active={tab === 'recent'} />
          </div>
        </>
      )}
    </div>
  );
}
