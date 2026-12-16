// S5-15b: pure helpers of the appointment report page (URL filters, range check, number formats).
import {
  APPOINTMENT_REPORT_MAX_DAYS,
  APPOINTMENT_STATUSES,
  type AppointmentReport,
} from '@spamkt/shared';
import { can, type Me } from '@/lib/auth/use-me';

export type ReportFilters = { from?: string; to?: string; branch?: string; performer?: string };

export const STATUS_ORDER = APPOINTMENT_STATUSES;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const validDate = (value: string | null): value is string => {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
};

export function parseReportFilters(params: URLSearchParams): ReportFilters {
  const from = params.get('from');
  const to = params.get('to');
  const branch = params.get('branch');
  const performer = params.get('performer');
  return {
    ...(validDate(from) ? { from } : {}),
    ...(validDate(to) ? { to } : {}),
    ...(branch && UUID.test(branch) ? { branch } : {}),
    ...(performer && UUID.test(performer) ? { performer } : {}),
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function validateRange(from?: string, to?: string): 'ok' | 'order' | 'tooLong' {
  if (!from || !to) return 'ok';
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);
  if (start > end) return 'order';
  return Math.round((end - start) / DAY_MS) + 1 > APPOINTMENT_REPORT_MAX_DAYS ? 'tooLong' : 'ok';
}

export function campaignTotalsParams(filters: ReportFilters): {
  from?: string;
  to?: string;
  branchIds?: string;
} {
  const { from, to, branch } = filters;
  return {
    ...(from && to && validateRange(from, to) === 'ok' ? { from, to } : {}),
    ...(branch ? { branchIds: branch } : {}),
  };
}

export const campaignTotalsAllowed = (me: Pick<Me, 'permissions'>): boolean =>
  can(me, 'campaign.create') || can(me, 'campaign.approve');

/** Money reports are branch data: `own` / `assigned` alone never covers them. */
export const reportCoversBranch = (me: Pick<Me, 'permissions'>): boolean => {
  const scope = me.permissions['report.view'];
  return scope !== undefined && (scope.all || scope.branchIds.length > 0);
};

export function billingBlocksAllowed(
  me: Pick<Me, 'permissions'>,
  branch?: string,
): { revenue: boolean; debt: boolean } {
  const scope = me.permissions['report.view'];
  const revenue =
    reportCoversBranch(me) &&
    (!branch || scope?.all === true || scope?.branchIds.includes(branch.toLowerCase()) === true);
  return { revenue, debt: revenue && can(me, 'customer.view') };
}

export const collectorFilterAllowed = (me: Pick<Me, 'permissions'>): boolean => {
  const scope = me.permissions['customer.payment'];
  return scope !== undefined && (scope.all || scope.branchIds.length > 0);
};

export const formatHours = (minutes: number): string =>
  new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 1 }).format(
    Math.round((minutes / 60) * 10) / 10,
  );

export const formatRate = (rate: number | null): string =>
  rate === null
    ? '—'
    : `${new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 1 }).format(
        Math.round(rate * 1000) / 10,
      )}%`;

export const isEmptyReport = (report: AppointmentReport): boolean =>
  STATUS_ORDER.every((status) => report.totals.byStatus[status] === 0) &&
  report.totals.scheduledMinutes === 0;
