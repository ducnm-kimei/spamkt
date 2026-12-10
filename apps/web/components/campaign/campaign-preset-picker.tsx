'use client';
// S17-01: first screen of "Tạo campaign": pick a ready-made care template or start from scratch.
import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { CAMPAIGN_PRESET_KEYS, type CampaignPresetKey } from '@/lib/campaign/presets';

export function CampaignPresetPicker({
  onPick,
}: Readonly<{ onPick: (key: CampaignPresetKey | 'custom') => void }>) {
  const t = useTranslations('campaign.presets');
  return (
    <div className="flex flex-col gap-4">
      <Button asChild variant="ghost" size="sm" className="self-start">
        <Link href="/campaign">← {t('back')}</Link>
      </Button>
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
        <div>
          <h1 className="text-xl font-semibold text-ink">{t('title')}</h1>
          <p className="text-sm text-ink-muted">{t('subtitle')}</p>
        </div>
        <ul className="grid grid-cols-2 gap-3 phone:grid-cols-1">
          {CAMPAIGN_PRESET_KEYS.map((key) => (
            <li key={key}>
              <Card className="h-full gap-2 px-[18px]">
                <h2 className="text-base font-semibold text-ink">{t(`items.${key}.title`)}</h2>
                <p className="flex-1 text-sm text-ink-muted">{t(`items.${key}.hint`)}</p>
                <Button
                  variant="outline"
                  className="self-start"
                  aria-label={t('useAria', { name: t(`items.${key}.title`) })}
                  onClick={() => onPick(key)}
                >
                  {t('use')}
                </Button>
              </Card>
            </li>
          ))}
        </ul>
        <div className="flex items-center justify-between gap-3 border-t border-line pt-4">
          <p className="text-sm text-ink-muted">{t('customHint')}</p>
          <Button variant="ghost" onClick={() => onPick('custom')}>
            {t('custom')}
          </Button>
        </div>
      </div>
    </div>
  );
}
