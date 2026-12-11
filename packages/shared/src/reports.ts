// S3-16e; US-INB-15; brainstorm §3.8; CLAUDE.md invariants 2, 7: response time report contracts.
// Numbers only: no customer name, phone or message text; staff names are internal data.
import { z } from 'zod';
import { slaMinutesSchema } from './sla.ts';

export const RESPONSE_REPORT_DEFAULT_DAYS = 7;
export const RESPONSE_REPORT_MAX_DAYS = 92;
export const RESPONSE_REPORT_TIME_ZONE = 'Asia/Ho_Chi_Minh';
export const RESPONSE_REPORT_MAX_ROWS = 200; // rows of byChannelAccount, of byResponder

// A calendar day (YYYY-MM-DD) in RESPONSE_REPORT_TIME_ZONE. A requested day before 2000 is refused,
// so the database never sees an out-of-range date (year 0000 passes the ISO pattern).
const isoDate = z.iso.date();
const requestDate = isoDate.refine((day) => day >= '2000-01-01');

/** GET /reports/response-times query, without `branchIds` (parseBranchFilter checks that key). */
export const responseTimeReportQuerySchema = z.strictObject({
  from: requestDate.optional(),
  to: requestDate.optional(),
});
export type ResponseTimeReportQuery = z.infer<typeof responseTimeReportQuerySchema>;

const count = z.int().min(0);
const seconds = z.int().min(0).nullable();

/**
 * One group's metrics. A wait belongs to the range by the customer's message time (`inbound_at`,
 * or `awaiting_reply_since` while still open), by day in RESPONSE_REPORT_TIME_ZONE.
 */
export const responseMetricsSchema = z.strictObject({
  /** Distinct conversations with a customer wait in the range (answered or still open). */
  conversations: count,
  /** First responses recorded (conversation_response_events). */
  answered: count,
  /** Of those, answered within the CURRENT threshold (0 when the SLA is off). */
  answeredWithinSla: count,
  /** Waits still open and already past the current threshold (0 when off, 0 per responder). */
  overdueOpen: count,
  /** answeredWithinSla / (answered + overdueOpen); null when the SLA is off or nothing counts. */
  withinSlaRate: z.number().min(0).max(1).nullable(),
  /** Median first response time (percentile_cont 0.5, rounded); null without a response. */
  medianSeconds: seconds,
  /** 90th percentile first response time (percentile_cont 0.9, rounded); null without one. */
  p90Seconds: seconds,
});
export type ResponseMetrics = z.infer<typeof responseMetricsSchema>;

export const responseTimeReportSchema = z.strictObject({
  from: isoDate,
  to: isoDate,
  timeZone: z.literal(RESPONSE_REPORT_TIME_ZONE),
  /** The tenant's threshold the report was computed with; null = SLA off. */
  slaMinutes: slaMinutesSchema.nullable(),
  totals: responseMetricsSchema,
  /**
   * Zalo accounts in the caller's scope (ADR 0003 M8: an account listed for one of its branches),
   * by name (unnamed last), then id. A removed account still counts.
   */
  byChannelAccount: z
    .array(
      z.strictObject({
        channelAccountId: z.uuid(),
        channelAccountName: z.string().nullable(),
        ...responseMetricsSchema.shape,
      }),
    )
    .max(RESPONSE_REPORT_MAX_ROWS),
  /** Responders, most answers first: staff members, and one row for the spa's own phone. */
  byResponder: z
    .array(
      z.strictObject({
        origin: z.enum(['staff', 'other_device']),
        userId: z.uuid().nullable(),
        name: z.string().nullable(),
        ...responseMetricsSchema.shape,
      }),
    )
    .max(RESPONSE_REPORT_MAX_ROWS),
});
export type ResponseTimeReport = z.infer<typeof responseTimeReportSchema>;
