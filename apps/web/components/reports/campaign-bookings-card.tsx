'use client';

import { useTranslations } from 'use-intl';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import type { Me } from '@/lib/auth/use-me';
import {
  campaignTotalsAllowed,
  campaignTotalsParams,
  type ReportFilters,
} from '@/lib/reports/model';
import { useCampaignTotals } from '@/lib/reports/queries';

const formatDay = (day: string): string => day.split('-').reverse().join('/');

export function CampaignBookingsCard({
  me,
  filters,
}: Readonly<{ me: Me; filters: ReportFilters }>) {
  const t = useTranslations('reports.campaignBookings');
  const allowed = campaignTotalsAllowed(me);
  const q = useCampaignTotals(filters, allowed);
  const data = q.data;
  // A partial or invalid date range makes the appointment report differ from the server's default
  // window, so the card stays hidden rather than showing numbers for another period.
  const wantsRange = Boolean(filters.from || filters.to);
  if (
    !allowed ||
    (wantsRange && !campaignTotalsParams(filters).from) ||
    q.isError ||
    !data ||
    typeof data.bookings !== 'number' ||
    typeof data.bookingsCompleted !== 'number' ||
    typeof data.from !== 'string' ||
    typeof data.to !== 'string'
  ) {
    return null;
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2" className="text-sm font-medium text-ink-muted">
          {t('title')}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-3xl font-semibold text-ink">
          {t('value', { bookings: data.bookings, completed: data.bookingsCompleted })}
        </p>
        <p className="mt-1 text-xs text-ink-muted">
          {t('range', { from: formatDay(data.from), to: formatDay(data.to) })}
        </p>
      </CardContent>
    </Card>
  );
}
