import { useTranslations } from 'use-intl';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

/** A daily cap this high means no daily cap (UNFRIENDED_LIMIT.perDay). */
const NO_DAY_CAP = 100_000;

export function AccountLimitsCard({
  limit,
}: Readonly<{ limit: { perHour: number; perDay: number } }>) {
  const t = useTranslations('settings.campaign.limits');
  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">{t('title')}</CardTitle>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-2 text-sm">
        <p>
          {limit.perDay >= NO_DAY_CAP
            ? t('unfriendedNoDayCap', { perHour: limit.perHour })
            : t('unfriended', { perHour: limit.perHour, perDay: limit.perDay })}
        </p>
        <p className="text-ink-muted">{t('note')}</p>
      </CardContent>
    </Card>
  );
}
