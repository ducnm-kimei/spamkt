'use client';

import type { SegmentPreviewDto } from '@spamkt/shared';
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { can, type Me } from '@/lib/auth/use-me';
import { dayDiagram, daysLeft } from '@/lib/campaign/continuous';
import { branchNameOf, formatCampaignTime } from '@/lib/campaign/model';
import { accountOptions } from '@/lib/campaign/preview';
import { useSegmentList } from '@/lib/campaign/segment-queries';
import {
  audienceOptionsOf,
  chosenAudienceOptions,
  previewMessage,
  type WizardDraft,
} from '@/lib/campaign/wizard';
import type { CampaignDraft } from '@/lib/campaign/settings';
import { useChannelHealth } from '@/lib/channel/queries';
import { CampaignBubble } from './campaign-bubble';
import { WizardStepGuardrails } from './wizard-step-guardrails';

export function WizardStepConfirm({
  me,
  draft,
  preview,
  startsAt,
  message,
  audienceCount,
  branchName,
  nowMs = Date.now(),
  rules,
  rulesAreDefault = false,
  imageUrl = null,
}: Readonly<{
  me: Me;
  draft: WizardDraft;
  preview: SegmentPreviewDto | null;
  startsAt: string | null;
  message: string | null;
  audienceCount?: number | null;
  branchName?: string;
  nowMs?: number;
  rules?: CampaignDraft;
  rulesAreDefault?: boolean;
  imageUrl?: string | null;
}>) {
  const t = useTranslations('campaign');
  const id = useId();
  const segments = useSegmentList('active');
  const segment = segments.data?.pages
    .flatMap((page) => page.items)
    .find((item) => item.id === draft.segmentId);
  const c = draft.continuous;
  const branch = branchName ?? branchNameOf(me, draft.branchId) ?? '—';
  const trigger = c
    ? [
        t(`wizard.trigger.${c.triggerType}`),
        c.triggerType === 'appointment_completed'
          ? c.serviceMode === 'all'
            ? t('wizard.trigger.allServices')
            : t('wizard.summary.services', { count: c.serviceIds.length })
          : null,
        c.triggerType === 'appointment_completed' || c.triggerType === 'new_customer'
          ? t('wizard.summary.afterDelay', {
              value: c.delayValue,
              unit: t(
                c.delayUnit === 'hour' ? 'wizard.trigger.unitHour' : 'wizard.trigger.unitDay',
              ),
            })
          : null,
        c.triggerType === 'reactivation'
          ? t('wizard.summary.inactive', { days: c.inactiveDays })
          : null,
        c.triggerType === 'package_expiring'
          ? t('wizard.summary.beforeExpiry', { days: c.daysBefore ?? 7 })
          : null,
      ]
        .filter((part) => part !== null)
        .join(' · ')
    : '';
  const chosen = c ? [] : chosenAudienceOptions(audienceOptionsOf(draft));
  const diagram = c ? dayDiagram(c.steps) : null;
  const rows = [
    ['name', draft.name],
    ['kind', t(`kinds.${c?.kind ?? 'broadcast'}`)],
    ['branch', c ? branch : (branchNameOf(me, draft.branchId) ?? '—')],
    ['account', can(me, 'channel.view') ? <AccountLabel draft={draft} /> : '—'],
    ...(c ? [['trigger', trigger] as const] : []),
    ['segment', segment?.name ?? '—'],
    [
      'audience',
      c
        ? audienceCount == null
          ? '—'
          : t('wizard.summary.count', { count: audienceCount })
        : preview
          ? t('wizard.summary.count', { count: preview.afterExclusions })
          : '—',
    ],
    ...(chosen.length > 0
      ? [['alsoSend', chosen.map((key) => t(`audienceOptions.${key}`)).join(' · ')] as const]
      : []),
    ['start', c ? t('wizard.summary.startOnApproval') : formatCampaignTime(startsAt)],
    ...(c
      ? [
          [
            'end',
            c.endDate
              ? t('wizard.summary.endValue', {
                  date: c.endDate.split('-').reverse().join('/'),
                  n: daysLeft(c.endDate, nowMs),
                })
              : '—',
          ] as const,
        ]
      : []),
  ] as const;
  return (
    <div className="flex flex-col gap-4">
      <dl className="flex flex-col gap-2 text-sm text-ink">
        {rows.map(([key, value]) => (
          <div key={key} className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-4">
            <dt className="font-medium">{t(`wizard.summary.${key}`)}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
      </dl>
      {c ? (
        <>
          {c.steps.map((step, i) => (
            <section key={i} aria-labelledby={`${id}-${i}`} className="flex flex-col gap-2">
              <h3 id={`${id}-${i}`} className="text-sm font-medium text-ink">
                {c.kind === 'drip'
                  ? t('wizard.sequence.day', { day: diagram?.[i]?.day ?? '—', n: i + 1 })
                  : t('wizard.previewTitle')}
              </h3>
              <p className="max-w-sm self-start whitespace-pre-wrap break-words rounded-2xl border border-line bg-surface-raised px-4 py-3 text-sm text-ink">
                {previewMessage(step.template, {
                  customerName: t('wizard.sampleName'),
                  branchName: branch,
                  linkLabel: t('wizard.linkLabel'),
                }) ?? t('wizard.previewEmpty')}
              </p>
            </section>
          ))}
          <p className="text-sm text-ink-muted">{t('wizard.sampleNote')}</p>
        </>
      ) : (
        <section aria-labelledby={id} className="flex flex-col gap-2">
          <h3 id={id} className="text-sm font-medium text-ink">
            {t('wizard.previewTitle')}
          </h3>
          <CampaignBubble
            text={message ?? t('wizard.previewEmpty')}
            imageUrl={imageUrl}
            className="border border-line bg-surface-raised text-ink"
          />
        </section>
      )}
      <p className="text-sm text-ink-muted">{t('wizard.priorityNote')}</p>
      {rules ? (
        <details className="rounded-lg border border-line px-4 py-3">
          <summary className="cursor-pointer text-sm font-medium text-ink">
            {t('wizard.steps.guardrails')}
          </summary>
          <div className="mt-3">
            <WizardStepGuardrails
              rules={rules}
              isDefault={rulesAreDefault}
              continuous={draft.continuous !== undefined}
              options={c ? undefined : draft.audienceOptions}
            />
          </div>
        </details>
      ) : null}
    </div>
  );
}

function AccountLabel({ draft }: Readonly<{ draft: WizardDraft }>) {
  const health = useChannelHealth();
  return (
    accountOptions(health.data?.items ?? [], draft.branchId).find(
      (account) => account.id === draft.channelAccountId,
    )?.label ?? '—'
  );
}
