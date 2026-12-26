'use client';
// segment-import-spec.md: progress of a list uploaded into a segment, and the rows a person must
// decide. Only the uploader reads it; the server masks names and phones.
import { useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { type CustomerMatchRow, BACKGROUND_LOOKUPS_PER_HOUR } from '@spamkt/shared';
import { Results } from '@/components/customers/match-import';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { can, type Me } from '@/lib/auth/use-me';
import { useChannelHealth } from '@/lib/channel/queries';
import { importProblem } from '@/lib/customers/import';
import {
  isRefusal,
  matchProblem,
  useDecideRow,
  useMatchRows,
  useMatchStatus,
} from '@/lib/customers/match-import';

type Problem = ReturnType<typeof matchProblem> | null;

/** Whole hours, at least one, to look `count` phones up on one Zalo account. */
export const lookupHours = (count: number) =>
  Math.max(1, Math.ceil(count / BACKGROUND_LOOKUPS_PER_HOUR));

export function SegmentListPanel({ me, importId }: Readonly<{ me: Me; importId: string }>) {
  const t = useTranslations('campaign.segment.upload');
  const errors = useTranslations('customers.import.error');
  const query = useMatchStatus(can(me, 'customer.import') ? importId : null);
  const [problem, setProblem] = useState<Problem>(null);
  const health = useChannelHealth();
  if (!can(me, 'customer.import') || isRefusal(query.error))
    return <Notice>{t('uploaderOnly')}</Notice>;
  if (query.isError && query.data === undefined)
    return (
      <Notice tone="danger" live>
        {errors(importProblem(query.error))}
      </Notice>
    );
  if (query.data === undefined) return <Skeleton className="h-24" />;
  const { data } = query;
  const waiting = data.reasons.lookup_waiting ?? 0;
  // Without its file a row can no longer be decided.
  const settled =
    data.status === 'completed' && data.segment?.lookupStatus !== 'waiting' && data.fileAvailable;
  const uncertain = data.reasons.needs_review ?? 0;
  const mismatch = settled ? (data.reasons.name_mismatch ?? 0) : 0;
  const review = uncertain + mismatch;
  const status = data.segment?.lookupStatus;
  const account = health.data?.items.find((a) => a.id === data.segment?.channelAccountId);
  return (
    <section aria-label={t('panel')} className="flex flex-col gap-3">
      {problem ? (
        <Notice tone="danger" live>
          {errors(problem)}
        </Notice>
      ) : null}
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {(
          [
            ['inSegment', data.applied],
            ['waiting', waiting],
            ['review', review],
            ['left', data.unmatched - waiting - review],
          ] as const
        ).map(([key, value]) => (
          <div key={key}>
            <dt className="text-sm text-ink-muted">{t(key)}</dt>
            <dd className="text-lg font-semibold">{value}</dd>
          </div>
        ))}
      </dl>
      {data.status === 'running' || status === 'waiting' ? (
        <p role="status">{t('matching')}</p>
      ) : null}
      {status === 'running' && waiting > 0 ? (
        <p role="status">{t('lookingUp', { count: waiting, hours: lookupHours(waiting) })}</p>
      ) : null}
      {status === 'running' && account !== undefined && account.sessionState !== 'connected' ? (
        <Notice tone="warning">{t('disconnected')}</Notice>
      ) : null}
      {status === 'stopped' ? (
        <Notice tone="warning">{t(data.status === 'failed' ? 'matchFailed' : 'stopped')}</Notice>
      ) : null}
      {uncertain > 0 ? <Review id={importId} reason="needs_review" onProblem={setProblem} /> : null}
      {mismatch > 0 ? <Review id={importId} reason="name_mismatch" onProblem={setProblem} /> : null}
      <details>
        <summary className="cursor-pointer text-sm font-medium">{t('details')}</summary>
        <div className="flex flex-col gap-3 pt-3">
          <Results data={data} onProblem={setProblem} />
        </div>
      </details>
    </section>
  );
}

function Review({
  id,
  reason,
  onProblem,
}: Readonly<{
  id: string;
  reason: 'needs_review' | 'name_mismatch';
  onProblem: (problem: Problem) => void;
}>) {
  const t = useTranslations('campaign.segment.upload');
  const rows = useMatchRows(id, 'unmatched', reason);
  const items = rows.data?.pages.flatMap((page) => page.items) ?? [];
  const title = useRef<HTMLHeadingElement>(null);
  return (
    <div className="flex flex-col gap-3">
      <h3 ref={title} tabIndex={-1} className="text-sm font-semibold text-ink">
        {t(reason === 'name_mismatch' ? 'mismatchTitle' : 'reviewTitle')}
      </h3>
      <p className="text-sm text-ink-muted">
        {t(reason === 'name_mismatch' ? 'mismatchHelp' : 'reviewHelp')}
      </p>
      <ul className="flex flex-col gap-3">
        {items.map((row) => (
          <ReviewCard
            key={row.row}
            id={id}
            row={row}
            onProblem={onProblem}
            // The card and its focused button go away.
            onDecided={() => title.current?.focus()}
          />
        ))}
      </ul>
      {rows.hasNextPage ? (
        <Button
          type="button"
          variant="outline"
          aria-disabled={rows.isFetchingNextPage}
          onClick={() => {
            if (!rows.isFetchingNextPage) void rows.fetchNextPage();
          }}
        >
          {t('more')}
        </Button>
      ) : null}
    </div>
  );
}

function ReviewCard({
  id,
  row,
  onProblem,
  onDecided,
}: Readonly<{
  id: string;
  row: CustomerMatchRow;
  onProblem: (problem: Problem) => void;
  onDecided: () => void;
}>) {
  const t = useTranslations('campaign.segment.upload');
  const decide = useDecideRow(id);
  const send = (body: Parameters<typeof decide.mutate>[0]['body']) => {
    if (decide.isPending) return;
    onProblem(null);
    decide.mutate(
      { row: row.row, body },
      { onSuccess: onDecided, onError: (error) => onProblem(matchProblem(error)) },
    );
  };
  const mismatch = row.reason === 'name_mismatch';
  // Someone else with a phone: looked up on Zalo first, then joined or created.
  const lookup = mismatch && row.phoneMasked !== null;
  const inFile = [row.name, row.code, row.phoneMasked].filter(Boolean).join(' · ');
  return (
    <li className="flex flex-col gap-3 rounded-control border border-line p-4">
      <dl className="flex flex-col gap-1 text-sm">
        <div>
          <dt className="inline text-ink-muted">{t('inFile', { row: row.row })} </dt>
          <dd className="inline font-medium">{inFile}</dd>
        </div>
        {mismatch ? null : (
          <div>
            <dt className="inline text-ink-muted">{t('zaloFound')} </dt>
            <dd className="inline font-medium">{row.zaloName ?? t('noName')}</dd>
          </div>
        )}
      </dl>
      {row.candidates.length === 0 ? <p className="text-sm">{t('noCandidate')}</p> : null}
      {row.candidates.map((c) => {
        const name = c.alias ?? c.fullName ?? c.zaloName ?? t('noName');
        return (
          <div key={c.id} className="flex flex-col gap-2 border-t border-line pt-3 text-sm">
            <p>
              {t('candidate', {
                alias: c.alias ?? '—',
                fullName: c.fullName ?? '—',
                zaloName: c.zaloName ?? '—',
                code: c.code ?? '—',
              })}
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="self-start"
              aria-label={t('mergeInto', { name })}
              aria-disabled={decide.isPending}
              onClick={() => send({ action: 'merge', customerId: c.id })}
            >
              {t('merge')}
            </Button>
          </div>
        );
      })}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="self-start"
        aria-label={t(lookup ? 'lookupFor' : 'createFor', { row: row.row })}
        aria-disabled={decide.isPending}
        onClick={() => send({ action: lookup ? 'lookup' : 'create' })}
      >
        {t(lookup ? 'lookup' : 'create')}
      </Button>
    </li>
  );
}
