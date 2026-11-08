'use client';
import { TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import type { ChannelCard } from '@/lib/channel/cards';
import { sessionIcon, sessionStateKey, sessionTone, statusReasonKey } from '@/lib/channel/labels';
import type { BranchRow } from './branch-accounts';

export function ChannelCards({
  cards,
  asOf,
  renderActions,
  healthFailed,
}: Readonly<{
  cards: readonly ChannelCard[];
  asOf: string | null;
  renderActions?: (row: BranchRow) => ReactNode;
  healthFailed: boolean;
}>) {
  const t = useTranslations('channel');
  const format = useFormatter();
  const reference = asOf === null ? null : new Date(asOf);
  const day = (date: Date) => format.dateTime(date, { dateStyle: 'short' });
  const when = (iso: string | null) => {
    const date = iso === null ? null : new Date(iso);
    if (date === null || Number.isNaN(date.getTime())) return t('none');
    const today =
      reference !== null && !Number.isNaN(reference.getTime()) && day(date) === day(reference);
    return format.dateTime(
      date,
      today ? { timeStyle: 'short' } : { dateStyle: 'short', timeStyle: 'short' },
    );
  };

  return (
    <ul
      aria-label={t('cards.title')}
      className="grid gap-4 min-[761px]:grid-cols-2 min-[1101px]:grid-cols-3"
    >
      {cards.map((card) => {
        const health = healthFailed ? null : card.health;
        const unconfirmed = card.sessionState === 'connected' && card.unconfirmed;
        const Icon = sessionIcon(card.sessionState, unconfirmed);
        return (
          <li key={card.key} className="min-w-0">
            <Card className="h-full">
              <CardHeader>
                <div className="mb-3 flex items-start justify-between gap-3">
                  <span
                    aria-hidden="true"
                    className="flex size-10 shrink-0 items-center justify-center rounded-control bg-brand-soft font-bold text-brand"
                  >
                    Z
                  </span>
                  <Badge tone={sessionTone(card.sessionState, unconfirmed)}>
                    <Icon aria-hidden="true" className="mr-1 size-3.5 shrink-0" />
                    {unconfirmed
                      ? t('state.unconfirmed')
                      : card.sessionState === null
                        ? t('state.notConnected')
                        : t(sessionStateKey(card.sessionState))}
                  </Badge>
                </div>
                <CardTitle as="h3">{card.branchName}</CardTitle>
                {card.account ? (
                  <p className="text-sm text-ink-muted">
                    {t('cards.account', { name: card.account.displayName ?? t('none') })}
                  </p>
                ) : null}
              </CardHeader>
              {card.account ? (
                <CardContent>
                  <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
                    <dt>{t('board.lastEvent')}</dt>
                    <dd>{when(health?.lastEventAt ?? null)}</dd>
                    <dt>{t('board.lastProbe')}</dt>
                    <dd>
                      {health && unconfirmed ? (
                        <span role="img" aria-label={t('board.probeStale')}>
                          <TriangleAlert
                            aria-hidden="true"
                            className="mr-1 inline size-4 text-warning"
                          />
                        </span>
                      ) : null}
                      {when(health?.lastProbeAt ?? null)}
                    </dd>
                    <dt>{t('board.drops')}</dt>
                    <dd>{health?.drops24h ?? t('none')}</dd>
                    <dt>{t('board.reason')}</dt>
                    <dd>{health ? t(statusReasonKey(health.statusReason)) : t('none')}</dd>
                    <dt>{t('board.changedAt')}</dt>
                    <dd>{when(health?.statusChangedAt ?? null)}</dd>
                  </dl>
                </CardContent>
              ) : null}
              {card.row && renderActions ? (
                <CardFooter className="mt-auto flex-wrap [&_button]:min-h-11">
                  {renderActions(card.row)}
                </CardFooter>
              ) : null}
            </Card>
          </li>
        );
      })}
    </ul>
  );
}
