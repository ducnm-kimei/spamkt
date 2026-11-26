'use client';

import type { SegmentPreviewDto } from '@spamkt/shared';
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { can, type Me } from '@/lib/auth/use-me';
import { branchNameOf, formatCampaignTime } from '@/lib/campaign/model';
import { accountOptions } from '@/lib/campaign/preview';
import { useSegmentList } from '@/lib/campaign/segment-queries';
import type { WizardDraft } from '@/lib/campaign/wizard';
import { useChannelHealth } from '@/lib/channel/queries';

export function WizardStepConfirm({
  me,
  draft,
  preview,
  startsAt,
  message,
}: Readonly<{
  me: Me;
  draft: WizardDraft;
  preview: SegmentPreviewDto | null;
  startsAt: string | null;
  message: string | null;
}>) {
  const t = useTranslations('campaign');
  const id = useId();
  const segments = useSegmentList('active');
  const segment = segments.data?.pages
    .flatMap((page) => page.items)
    .find((item) => item.id === draft.segmentId);
  const rows = [
    ['name', draft.name],
    ['kind', t('kinds.broadcast')],
    ['branch', branchNameOf(me, draft.branchId) ?? '—'],
    ['account', can(me, 'channel.view') ? <AccountLabel draft={draft} /> : '—'],
    ['segment', segment?.name ?? '—'],
    ['audience', preview ? t('wizard.summary.count', { count: preview.afterExclusions }) : '—'],
    ['start', formatCampaignTime(startsAt)],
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
      <section aria-labelledby={id} className="flex flex-col gap-2">
        <h3 id={id} className="text-sm font-medium text-ink">
          {t('wizard.previewTitle')}
        </h3>
        <p className="max-w-sm self-start whitespace-pre-wrap break-words rounded-2xl border border-line bg-surface-raised px-4 py-3 text-sm text-ink">
          {message ?? t('wizard.previewEmpty')}
        </p>
      </section>
      <p className="text-sm text-ink-muted">{t('wizard.priorityNote')}</p>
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
