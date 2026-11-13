'use client';
// S3-18h; US-CUS-08; brainstorm §3.9; invariants 2, 3, 7, 8: the "Đồng ý" tab. Status and history
// come from the API as is; recording needs customer.clinical.note and a configured text version
// (the server checks the branch again). Rows are append-only: nothing here edits or deletes one.
import { CLINICAL_ERROR_CODES, DISPLAY_TIME_ZONE, type ConsentEntry } from '@spamkt/shared';
import Link from 'next/link';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api/client';
import { can, useMe } from '@/lib/auth/use-me';
import { CONSENT_KEY, useCustomerConsents, useRecordConsent } from '@/lib/customers/consents';
import { editBranchOptions } from '@/lib/customers/model';
import { useQueryClient } from '@tanstack/react-query';

type Problem = 'notConfigured' | 'unchanged' | 'forbidden' | 'failed';

const dayOf = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: DISPLAY_TIME_ZONE,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(new Date(iso));

function problemOf(error: unknown): Problem {
  if (!(error instanceof ApiError)) return 'failed';
  if (error.code === CLINICAL_ERROR_CODES.CONSENT_TEXT_NOT_CONFIGURED) return 'notConfigured';
  if (error.code === CLINICAL_ERROR_CODES.CONSENT_UNCHANGED) return 'unchanged';
  return error.status === 403 || error.status === 404 ? 'forbidden' : 'failed';
}

const SELECT_CLASS =
  'h-11 rounded-control border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm';

export function ConsentTab({
  customerId,
  primaryBranchId,
}: Readonly<{ customerId: string; primaryBranchId: string }>) {
  const t = useTranslations('customers.consent');
  const me = useMe();
  const client = useQueryClient();
  const query = useCustomerConsents(customerId, true);
  const record = useRecordConsent(customerId);
  const branchField = useId();
  // The action is frozen when the dialog opens: a refetch under it must not flip grant to withdraw.
  const [asking, setAsking] = useState<ConsentEntry['status'] | null>(null);
  const [branchId, setBranchId] = useState('');
  const [problem, setProblem] = useState<Problem | null>(null);
  const branches = me.data ? editBranchOptions(me.data, 'customer.clinical.note') : [];
  const canRecord = me.data !== undefined && can(me.data, 'customer.clinical.note');
  const canSettings = me.data !== undefined && can(me.data, 'tenant.settings');
  const data = query.data;

  const describe = (entry: ConsentEntry) =>
    t('meta', {
      method: t(`method.${entry.method}`),
      by: entry.recordedBy.name ?? t('unknownUser'),
      date: dayOf(entry.recordedAt),
      version: entry.textVersion,
    });

  const status = data?.effective?.status ?? null;
  const granted = status === 'granted';
  const submit = () => {
    if (record.isPending || branchId === '' || asking === null) return;
    setProblem(null);
    record.mutate(
      { status: asking, branchId },
      {
        onSuccess: () => setAsking(null),
        onError: (error) => {
          const next = problemOf(error);
          setProblem(next);
          if (next === 'unchanged') {
            setAsking(null);
            void client.invalidateQueries({ queryKey: CONSENT_KEY(customerId) });
          }
        },
      },
    );
  };

  let body;
  if (query.isError) {
    body = (
      <Notice tone="danger" live>
        <p className="font-medium">{t('loadError')}</p>
        <Button variant="outline" className="mt-2" onClick={() => void query.refetch()}>
          {t('retry')}
        </Button>
      </Notice>
    );
  } else if (!data) {
    body = (
      <div role="status">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-20" />
      </div>
    );
  } else {
    body = (
      <>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-medium">{t('subject')}</p>
          <Badge tone={granted ? 'success' : status === 'withdrawn' ? 'warning' : 'neutral'}>
            {t(`status.${status ?? 'none'}`)}
          </Badge>
        </div>
        {data.effective ? (
          <p className="text-sm text-ink-muted">{describe(data.effective)}</p>
        ) : null}
        {data.currentTextVersion === null ? (
          <Notice tone="warning">
            <p>{t('notConfigured')}</p>
            {canSettings ? (
              <Link
                href="/cai-dat/du-lieu-khach"
                className="inline-flex min-h-11 items-center font-medium underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
              >
                {t('settings')}
              </Link>
            ) : null}
          </Notice>
        ) : null}
        {canRecord && branches.length > 0 && (granted || data.currentTextVersion !== null) ? (
          <div>
            <Button
              onClick={() => {
                setProblem(null);
                setBranchId(
                  branches.some((b) => b.id === primaryBranchId)
                    ? primaryBranchId
                    : (branches[0]?.id ?? ''),
                );
                setAsking(granted ? 'withdrawn' : 'granted');
              }}
            >
              {granted ? t('withdraw') : t('grant')}
            </Button>
          </div>
        ) : null}
        {problem !== null && asking === null ? (
          <Notice tone={problem === 'unchanged' ? 'info' : 'danger'} live>
            {t(`problem.${problem}`)}
          </Notice>
        ) : null}
        <section aria-labelledby={`${branchField}-history`} className="flex flex-col gap-2">
          <h3 id={`${branchField}-history`} className="text-sm font-semibold">
            {t('history')}
          </h3>
          {data.history.length === 0 ? (
            <p className="text-sm text-ink-muted">{t('historyEmpty')}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {data.history.map((entry) => (
                <li key={entry.id} className="text-sm">
                  <Badge tone={entry.status === 'granted' ? 'success' : 'warning'}>
                    {t(`status.${entry.status}`)}
                  </Badge>{' '}
                  <span className="text-ink-muted">{describe(entry)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </>
    );
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">{t('title')}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">{body}</CardContent>
      <Dialog
        open={asking !== null}
        onOpenChange={(next) => !next && setAsking(null)}
        title={asking === 'withdrawn' ? t('withdraw') : t('grant')}
        description={t('confirmBody', {
          version:
            (asking === 'withdrawn' ? data?.effective?.textVersion : data?.currentTextVersion) ??
            '',
        })}
        dismissOnBackdrop={false}
        footer={
          <>
            <Button variant="outline" onClick={() => setAsking(null)}>
              {t('cancel')}
            </Button>
            <Button aria-disabled={record.isPending} onClick={submit}>
              {t('confirm')}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-1">
          <label htmlFor={branchField} className="text-sm font-medium">
            {t('branch')}
          </label>
          <select
            id={branchField}
            value={branchId}
            className={SELECT_CLASS}
            onChange={(event) => setBranchId(event.target.value)}
          >
            {branches.map((branch) => (
              <option key={branch.id} value={branch.id}>
                {branch.name}
              </option>
            ))}
          </select>
        </div>
        {problem !== null && problem !== 'unchanged' ? (
          <Notice tone="danger" live>
            {t(`problem.${problem}`)}
          </Notice>
        ) : null}
      </Dialog>
    </Card>
  );
}
