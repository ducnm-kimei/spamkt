'use client';
// Owner 25/12/2026: a one-off campaign may also reach customers the protections normally skip.
import { useId, type Dispatch } from 'react';
import { useTranslations } from 'use-intl';
import type { CampaignAudienceOptions } from '@spamkt/shared';
import { audienceOptionsOf, type WizardAction, type WizardDraft } from '@/lib/campaign/wizard';

const KEYS = [
  'messageFirst',
  'lookupUnknown',
  'includeOpenConversations',
  'includeRecentContacts',
] as const;

export function WizardAudienceOptions({
  draft,
  dispatch,
}: Readonly<{ draft: WizardDraft; dispatch: Dispatch<WizardAction> }>) {
  const t = useTranslations('campaign.audienceOptions');
  const id = useId();
  const options = audienceOptionsOf(draft);
  const set = (key: keyof CampaignAudienceOptions, on: boolean) => {
    const next = { ...options, [key]: on };
    // A customer found by phone has no conversation yet, so the lookup needs messageFirst.
    if (key === 'lookupUnknown' && on) next.messageFirst = true;
    if (key === 'messageFirst' && !on) next.lookupUnknown = false;
    dispatch({ type: 'set', patch: { audienceOptions: next } });
  };
  return (
    <fieldset className="flex flex-col gap-1">
      <legend className="mb-1 text-sm font-medium text-ink">{t('legend')}</legend>
      {KEYS.map((key) => (
        <label
          key={key}
          className="flex min-h-11 cursor-pointer items-start gap-3 py-1.5 text-sm text-ink"
        >
          <input
            type="checkbox"
            className="mt-0.5 size-5 shrink-0 accent-brand"
            checked={options[key]}
            aria-describedby={`${id}-${key}`}
            onChange={(event) => set(key, event.target.checked)}
          />
          <span className="flex flex-col">
            {t(key)}
            <span id={`${id}-${key}`} className="text-ink-muted">
              {t(`${key}Hint`)}
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}
