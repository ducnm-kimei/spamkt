'use client';

import { Check } from 'lucide-react';
import { useTranslations } from 'use-intl';
import type { CampaignAudienceOptions } from '@spamkt/shared';
import { guardrailItems } from '@/lib/campaign/model';
import type { CampaignDraft } from '@/lib/campaign/settings';

export function WizardStepGuardrails({
  rules,
  isDefault,
  continuous = false,
  options,
}: Readonly<{
  rules: CampaignDraft;
  isDefault: boolean;
  continuous?: boolean;
  options?: CampaignAudienceOptions | undefined;
}>) {
  const t = useTranslations('campaign');
  return (
    <div className="flex flex-col gap-4">
      <ul
        aria-label={t('wizard.steps.guardrails')}
        className="flex flex-col gap-1 text-sm text-ink"
      >
        {guardrailItems(rules, options).map((item) => (
          <li key={item.key} className="flex items-start gap-2">
            <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success" />
            {t(`guardrails.${item.key}`, item.params)}
          </li>
        ))}
        {continuous
          ? (['oncePerCampaign', 'stopChain', 'lateStep', 'endDate'] as const).map((key) => (
              <li key={key} className="flex items-start gap-2">
                <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success" />
                {t(`guardrails.continuous.${key}`)}
              </li>
            ))
          : null}
      </ul>
      <p className="text-sm text-ink-muted">{t('wizard.accountLimits')}</p>
      {isDefault ? <p className="text-sm text-ink-muted">{t('wizard.rulesDefault')}</p> : null}
    </div>
  );
}
