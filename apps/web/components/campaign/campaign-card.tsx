'use client';

import { Flower2 } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import type { Me } from '@/lib/auth/use-me';
import {
  branchNameOf,
  countsOf,
  pauseNotice,
  reportAllowed,
  STATUS_TONE,
  type Campaign,
} from '@/lib/campaign/model';
import { useCampaignReport } from '@/lib/campaign/queries';
import { endView, flowSteps, reportable, triggerView } from '@/lib/campaign/report';
import { CampaignActions } from './campaign-actions';

export function CampaignCard({ campaign, me }: Readonly<{ campaign: Campaign; me: Me }>) {
  const t = useTranslations('campaign');
  const counts = countsOf(campaign);
  const branch = branchNameOf(me, campaign.branchId);
  const pause = pauseNotice(campaign);
  const allowed = reportAllowed(me, campaign.branchId) && reportable(campaign.status);
  const report = useCampaignReport(campaign.id, { from: '', to: '' }, allowed);
  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        <div className="flex items-start justify-between gap-3">
          <div className="flex size-11 items-center justify-center rounded-control bg-brand-soft text-brand">
            <Flower2 aria-hidden="true" className="size-6" />
          </div>
          <Badge tone={STATUS_TONE[campaign.status]}>{t(`status.${campaign.status}`)}</Badge>
        </div>
        <h2 className="text-lg font-semibold text-ink">{campaign.name}</h2>
        <p className="text-sm text-ink-muted">
          {t(`kinds.${campaign.kind}`)}
          {branch ? ` · ${branch}` : ''}
        </p>
        {campaign.kind !== 'broadcast' ? (
          <>
            <TriggerLine trigger={campaign.trigger} />
            <EndLine endsAt={campaign.endsAt} />
          </>
        ) : null}
        {campaign.kind === 'drip' ? <FlowDiagram steps={campaign.steps} /> : null}
        <p className="font-semibold text-ink">{t('card.expected', { count: counts.expected })}</p>
        <CampaignStats counts={counts} />
        {allowed && report.data ? (
          <p className="text-sm text-ink-muted">
            {t('card.replied', { count: report.data.totals.replied })}
            {' · '}
            {t('card.bookings', { count: report.data.totals.bookings })}
          </p>
        ) : null}
        {pause ? (
          <Notice tone="warning">
            {pause.key === 'error_rate'
              ? t('pauseReason.error_rate', { pct: pause.pct ?? 0 })
              : t(`pauseReason.${pause.key}`)}
          </Notice>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <CampaignActions campaign={campaign} me={me} showCancel={false} />
          <Button asChild variant="outline" size="sm">
            <Link href={`/campaign/${campaign.id}`}>{t('detail.view')}</Link>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

export function TriggerLine({ trigger }: Readonly<{ trigger: unknown }>) {
  const t = useTranslations('campaign');
  const view = triggerView(trigger);
  if (!view) return null;
  const parts = [t(`wizard.trigger.${view.type}`)];
  if (view.type === 'appointment_completed')
    parts.push(
      view.allServices
        ? t('wizard.trigger.allServices')
        : t('wizard.summary.services', { count: view.serviceCount }),
    );
  if (view.type === 'appointment_completed' || view.type === 'new_customer')
    parts.push(
      t('wizard.summary.afterDelay', {
        value: view.delayValue,
        unit: t(view.delayUnit === 'hour' ? 'wizard.trigger.unitHour' : 'wizard.trigger.unitDay'),
      }),
    );
  if (view.type === 'reactivation')
    parts.push(t('wizard.summary.inactive', { days: view.inactiveDays }));
  if (view.daysBefore !== undefined)
    parts.push(t('wizard.summary.beforeExpiry', { days: view.daysBefore }));
  return <p className="text-sm text-ink-muted">{parts.join(' · ')}</p>;
}

export function EndLine({
  endsAt,
  nowMs = Date.now(),
}: Readonly<{ endsAt: string | null | undefined; nowMs?: number }>) {
  const t = useTranslations('campaign');
  const view = endView(endsAt, nowMs);
  if (!view) return null;
  return (
    <p className="text-sm text-ink-muted">
      {t(view.left > 0 ? 'flow.endsIn' : view.left === 0 ? 'flow.endsToday' : 'flow.ended', {
        date: view.date,
        n: view.left,
      })}
    </p>
  );
}

export function FlowDiagram({
  steps,
  report,
  customers = false,
}: Readonly<{
  steps: unknown;
  report?: Parameters<typeof flowSteps>[1];
  customers?: boolean;
}>) {
  const t = useTranslations('campaign');
  const diagram = flowSteps(steps, report);
  if (!diagram) return null;
  return (
    <ol aria-label={t('flow.diagram')} className="flex flex-wrap gap-2 text-sm text-ink-muted">
      {diagram.map((step, index) => (
        <li key={step.no} className="flex items-center gap-2">
          {index > 0 ? <span aria-hidden="true">→</span> : null}
          <span className="flex flex-col gap-1">
            <span>{t('flow.step', { day: step.day, n: step.no })}</span>
            {customers && step.customers !== null ? (
              <span>{t('flow.customers', { count: step.customers })}</span>
            ) : null}
          </span>
        </li>
      ))}
    </ol>
  );
}

export function CampaignStats({ counts }: Readonly<{ counts: ReturnType<typeof countsOf> }>) {
  const t = useTranslations('campaign.stats');
  return (
    <dl className="grid grid-cols-5 gap-2 border-y border-line py-3">
      {(['sent', 'unknown', 'failed', 'skipped', 'waiting'] as const).map((key) => (
        <div key={key} className="flex flex-col-reverse">
          <dt className="text-xs text-ink-muted">{t(key)}</dt>
          <dd className="text-xl font-semibold text-ink">{counts[key]}</dd>
        </div>
      ))}
    </dl>
  );
}
