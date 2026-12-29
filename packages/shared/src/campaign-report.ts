// S7-11a: aggregate campaign report contract. Values contain counts and codes only; no customer or
// message data crosses the report boundary.
import { z } from 'zod';

export const CAMPAIGN_REPORT_TIME_ZONE = 'Asia/Ho_Chi_Minh';
export const CAMPAIGN_REPORT_MAX_DAYS = 92;
export const CAMPAIGN_TOTALS_DEFAULT_DAYS = 7;
export const CAMPAIGN_KINDS = ['broadcast', 'event', 'drip', 'reactivation'] as const;

const isoDate = z.iso.date();
const requestDate = isoDate.refine((day) => day >= '2000-01-01' && day <= '2100-12-31');
export const campaignReportQuerySchema = z.strictObject({
  from: requestDate.optional(),
  to: requestDate.optional(),
});
export type CampaignReportQuery = z.infer<typeof campaignReportQuerySchema>;

export const campaignTotalsQuerySchema = z.strictObject({
  from: requestDate.optional(),
  to: requestDate.optional(),
});

const count = z.int().min(0);
export const campaignTotalsReportSchema = z.strictObject({
  from: isoDate,
  to: isoDate,
  timeZone: z.literal(CAMPAIGN_REPORT_TIME_ZONE),
  campaigns: count,
  sent: count,
  unknown: count,
  replied: count,
  repliedRate: z.number().min(0).max(1).nullable(),
  bookings: count,
  bookingsCompleted: count,
});
export type CampaignTotalsReport = z.infer<typeof campaignTotalsReportSchema>;

const code = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
const codeCountsSchema = z.strictObject({ code, count });

export const campaignReportMetricsSchema = z.strictObject({
  expected: count,
  sent: count,
  waiting: count,
  replied: count,
  repliedRate: z.number().min(0).max(1).nullable(),
  unknown: z.strictObject({ total: count, byCode: z.array(codeCountsSchema) }),
  failed: z.strictObject({ total: count, byCode: z.array(codeCountsSchema) }),
  skipped: z.strictObject({ total: count, byReason: z.array(codeCountsSchema) }),
  bookings: count,
  bookingsCompleted: count,
});
export type CampaignReportMetrics = z.infer<typeof campaignReportMetricsSchema>;

export const campaignReportSchema = z.strictObject({
  campaignId: z.uuid(),
  kind: z.enum(CAMPAIGN_KINDS),
  timeZone: z.literal(CAMPAIGN_REPORT_TIME_ZONE),
  from: isoDate.nullable(),
  to: isoDate.nullable(),
  totals: campaignReportMetricsSchema,
  steps: z.array(
    campaignReportMetricsSchema.extend({
      stepNo: z.number().int().min(1).max(5),
      customersAtStep: count.nullable(),
    }),
  ),
});
export type CampaignReport = z.infer<typeof campaignReportSchema>;

/** Replied recipients divided by sent recipients; a zero denominator has no meaningful rate. */
export function repliedRate(sent: number, replied: number): number | null {
  return sent === 0 ? null : replied / sent;
}
