'use client';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { useToast } from '@/components/ui/toast';
import {
  buildPatch,
  campaignSettingsErrorKey,
  endOptionsAfter,
  ERROR_PCT_OPTIONS,
  PER_CUSTOMER_OPTIONS,
  START_OPTIONS,
  usePatchCampaignSettings,
  withCurrent,
  type CampaignDraft,
  type CampaignSettings,
} from '@/lib/campaign/settings';

const SELECT =
  'h-11 min-w-24 rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand';

export function CampaignSettingsForm({ data }: Readonly<{ data: CampaignSettings }>) {
  const t = useTranslations('settings.campaign');
  const id = useId();
  const { toast } = useToast();
  const update = usePatchCampaignSettings();
  const base: CampaignDraft = {
    sendWindowStart: data.sendWindowStart,
    sendWindowEnd: data.sendWindowEnd,
    maxPerCustomer7d: data.maxPerCustomer7d,
    autoPauseErrorPct: data.autoPauseErrorPct,
  };
  const [draft, setDraft] = useState(base);
  const patch = buildPatch(base, draft);
  const idle = Object.keys(patch).length === 0 || update.isPending;
  const setStart = (start: string) =>
    setDraft((d) => ({
      ...d,
      sendWindowStart: start,
      sendWindowEnd: d.sendWindowEnd > start ? d.sendWindowEnd : endOptionsAfter(start, '')[0]!,
    }));
  const save = async () => {
    if (idle) return;
    update.reset();
    try {
      await update.mutateAsync(patch);
      toast({ title: t('saved') });
    } catch {
      // Shown below; the draft stays so the user can fix it.
    }
  };
  const select = (
    label: string,
    unit: string | null,
    value: string | number,
    opts: readonly (string | number)[],
    onChange: (v: string) => void,
  ) => {
    const field = `${id}-${label}`;
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <label htmlFor={field} className="text-sm font-medium">
          {label}
        </label>
        <select
          id={field}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className={SELECT}
        >
          {opts.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
        {unit ? <span className="text-sm text-ink-muted">{unit}</span> : null}
      </div>
    );
  };
  return (
    <Card>
      <CardContent className="flex min-w-0 flex-col gap-5">
        <fieldset className="flex min-w-0 flex-col gap-3">
          <legend className="text-sm font-semibold">{t('window.legend')}</legend>
          <p className="text-sm text-ink-muted">{t('window.hint')}</p>
          {select(
            t('window.start'),
            null,
            draft.sendWindowStart,
            withCurrent(START_OPTIONS, data.sendWindowStart),
            setStart,
          )}
          {select(
            t('window.end'),
            null,
            draft.sendWindowEnd,
            endOptionsAfter(draft.sendWindowStart, draft.sendWindowEnd),
            (v) => setDraft((d) => ({ ...d, sendWindowEnd: v })),
          )}
        </fieldset>
        {select(
          t('maxPerCustomer.label'),
          t('maxPerCustomer.unit'),
          draft.maxPerCustomer7d,
          withCurrent(PER_CUSTOMER_OPTIONS, data.maxPerCustomer7d),
          (v) => setDraft((d) => ({ ...d, maxPerCustomer7d: Number(v) })),
        )}
        {select(
          t('autoPause.label'),
          t('autoPause.unit'),
          draft.autoPauseErrorPct,
          withCurrent(ERROR_PCT_OPTIONS, data.autoPauseErrorPct),
          (v) => setDraft((d) => ({ ...d, autoPauseErrorPct: Number(v) })),
        )}
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
          <span id={`${id}-approval`} className="text-sm font-medium">
            {t('approval.label')}
          </span>
          <Button
            role="switch"
            aria-labelledby={`${id}-approval`}
            aria-describedby={`${id}-approval-hint`}
            aria-checked={true}
            aria-disabled="true"
            onClick={() => undefined}
          >
            {t('approval.on')}
          </Button>
        </div>
        <p id={`${id}-approval-hint`} className="text-sm text-ink-muted">
          {t('approval.hint')}
        </p>
        {update.isError ? (
          <FormError id="campaign-settings-error">
            {t(`errors.${campaignSettingsErrorKey(update.error)}`)}
          </FormError>
        ) : null}
        <div>
          <Button aria-disabled={idle} onClick={() => void save()}>
            {t('save')}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
