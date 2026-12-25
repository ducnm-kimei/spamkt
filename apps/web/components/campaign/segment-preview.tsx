'use client';
// S6-13c: how many customers a segment reaches from one Zalo account after the safety exclusions.
// The server computes every count; the panel never shows phones.
import Link from 'next/link';
import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import type { CampaignAudienceOptions, SegmentPreviewDto } from '@spamkt/shared';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { can, type Me } from '@/lib/auth/use-me';
import { useCampaignErrorText } from '@/lib/campaign/errors';
import {
  accountOptions,
  exclusionRows,
  previewBody,
  type PreviewSource,
} from '@/lib/campaign/preview';
import { useSegmentPreview } from '@/lib/campaign/segment-queries';
import { useChannelHealth } from '@/lib/channel/queries';
import { SEGMENT_SELECT } from './segment-filter-fields';

interface RunnerProps {
  source: PreviewSource;
  audienceOptions?: CampaignAudienceOptions | undefined;
  auto?: boolean;
  onResult?: (dto: SegmentPreviewDto) => void;
}

export function SegmentPreview({
  me,
  branchId,
  channelAccountId,
  ...runner
}: Readonly<RunnerProps & { me: Me; branchId: string | null; channelAccountId?: string }>) {
  const t = useTranslations('campaign.segment.preview');
  const headingId = useId();
  let body: ReactNode;
  if (!can(me, 'channel.view')) body = <Notice>{t('noChannelView')}</Notice>;
  else if (channelAccountId !== undefined)
    body = <PreviewRunner {...runner} channelAccountId={channelAccountId} />;
  else body = <AccountPicker {...runner} branchId={branchId} />;
  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-3 rounded-control border border-line p-4"
    >
      <h2 id={headingId} className="text-sm font-semibold text-ink">
        {t('title')}
      </h2>
      {body}
    </section>
  );
}

function AccountPicker({
  branchId,
  ...runner
}: Readonly<RunnerProps & { branchId: string | null }>) {
  const t = useTranslations('campaign.segment.preview');
  const tc = useTranslations('channel');
  const errorText = useCampaignErrorText();
  const id = useId();
  const health = useChannelHealth();
  const [picked, setPicked] = useState<string | null>(null);
  if (health.isPending) return <Skeleton className="h-10" />;
  if (health.isError) {
    return (
      <Notice tone="danger" live>
        {errorText(health.error)}
      </Notice>
    );
  }
  const options = accountOptions(health.data.items, branchId);
  const selected = options.find((o) => o.id === picked) ?? options[0];
  if (selected === undefined) {
    return (
      <div className="flex flex-col items-start gap-2">
        <Notice tone="warning">{t('noAccount')}</Notice>
        <Button asChild variant="outline">
          <Link href="/cai-dat/kenh-zalo">{t('connect')}</Link>
        </Button>
      </div>
    );
  }
  return (
    <>
      <div className="flex flex-col gap-1">
        <label htmlFor={id} className="text-sm font-medium text-ink">
          {t('account')}
        </label>
        <select
          id={id}
          className={SEGMENT_SELECT}
          value={selected.id}
          onChange={(e) => setPicked(e.target.value)}
        >
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {[
                o.label,
                branchId === null && o.label !== o.branchName ? o.branchName : null,
                o.state === 'connected' ? null : tc(`state.${o.state}`),
              ]
                .filter((part) => part !== null)
                .join(' · ')}
            </option>
          ))}
        </select>
      </div>
      <PreviewRunner {...runner} channelAccountId={selected.id} />
    </>
  );
}

function PreviewRunner({
  channelAccountId,
  source,
  audienceOptions,
  auto = false,
  onResult,
}: Readonly<RunnerProps & { channelAccountId: string }>) {
  const t = useTranslations('campaign.segment.preview');
  const tCampaign = useTranslations('campaign');
  const tCustomers = useTranslations('customers');
  const errorText = useCampaignErrorText();
  const preview = useSegmentPreview();
  const [shown, setShown] = useState<{ key: string; dto: SegmentPreviewDto } | null>(null);
  const requested = useRef<string | null>(null);
  const body = previewBody(channelAccountId, source, audienceOptions);
  const key = JSON.stringify(body);

  const run = () => {
    requested.current = key;
    preview.mutate(body, {
      onSuccess: (dto) => {
        setShown({ key, dto });
        onResult?.(dto);
      },
    });
  };
  const runAuto = useEffectEvent(() => {
    if (requested.current !== key) run();
  });

  // `auto`: once per distinct body (the ref also absorbs a second effect run in StrictMode).
  useEffect(() => {
    if (auto) runAuto();
  }, [auto, key]);

  const dto = shown?.dto;
  const sample = dto?.sample ?? null;
  const exclusions = dto === undefined ? [] : exclusionRows(dto);
  return (
    <div className="flex flex-col gap-3">
      {auto ? null : (
        <Button
          variant="outline"
          className="self-start"
          aria-disabled={preview.isPending}
          onClick={() => {
            if (!preview.isPending) run();
          }}
        >
          {t('run')}
        </Button>
      )}
      {preview.isError ? (
        <Notice tone="danger" live>
          {errorText(preview.error)}
        </Notice>
      ) : null}
      <div aria-live="polite" className="flex flex-col gap-2">
        {dto === undefined ? null : (
          <>
            {auto || shown?.key === key ? null : (
              <p className="text-sm text-warning">{t('stale')}</p>
            )}
            <p className="text-2xl font-semibold text-ink">
              {t('after', { count: dto.afterExclusions })}
            </p>
            <p className="text-sm text-ink-muted">{t('total', { count: dto.total })}</p>
            {dto.includedAdded > 0 ? (
              <p className="text-sm text-ink-muted">
                {t('includedAdded', { count: dto.includedAdded })}
              </p>
            ) : null}
            {dto.excludedRemoved > 0 ? (
              <p className="text-sm text-ink-muted">
                {t('excludedRemoved', { count: dto.excludedRemoved })}
              </p>
            ) : null}
            {dto.includedAdded > 0 || dto.excludedRemoved > 0 ? (
              <p className="text-sm text-ink-muted">{t('remaining', { count: dto.remaining })}</p>
            ) : null}
            {exclusions.length > 0 ? (
              <ul className="flex flex-col gap-1 text-sm text-ink">
                {exclusions.map((row) => (
                  <li key={row.reason}>
                    {tCampaign(`skip.${row.reason}`)} {row.count}
                  </li>
                ))}
              </ul>
            ) : null}
            {dto.notEvaluated.includes('frequency_cap') ? (
              <p className="text-sm text-ink-muted">{t('frequencyNote')}</p>
            ) : null}
            <p className="text-sm text-ink-muted">{t('dynamicNote')}</p>
            {sample !== null && sample.length > 0 ? (
              <p className="text-sm text-ink">
                {t('sample')} {sample.map((c) => c.name ?? tCustomers('unnamed')).join(' · ')}
              </p>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
