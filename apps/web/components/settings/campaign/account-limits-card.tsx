import { useTranslations } from 'use-intl';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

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
        <p>{t('unfriended', { perHour: limit.perHour, perDay: limit.perDay })}</p>
        <p className="text-ink-muted">{t('note')}</p>
      </CardContent>
    </Card>
  );
}
