import {
  CAMPAIGN_REPORT_MAX_DAYS,
  CAMPAIGN_SKIP_REASONS,
  sendErrorCodeSchema,
  utcMsToLocal,
  type CampaignStatus,
} from '@spamkt/shared';
import { daysLeft, triggerFromSaved } from './continuous';

export function reportable(status: CampaignStatus): boolean {
  return status !== 'draft' && status !== 'pending_approval' && status !== 'rejected';
}

export function triggerView(raw: unknown) {
  const saved = triggerFromSaved(raw);
  return saved
    ? {
        type: saved.triggerType,
        allServices: saved.serviceMode === 'all',
        serviceCount: saved.serviceIds.length,
        delayValue: saved.delayValue,
        delayUnit: saved.delayUnit,
        inactiveDays: Number(saved.inactiveDays),
      }
    : null;
}

export function flowSteps(
  steps: unknown,
  report?: { steps: { stepNo: number; customersAtStep: number | null }[] },
): { no: number; day: number; customers: number | null }[] | null {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  const result: { no: number; day: number; customers: number | null }[] = [];
  let day = 0;
  for (const [index, raw] of (steps as unknown[]).entries()) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !('delayDays' in raw))
      return null;
    const delay = raw.delayDays;
    if (typeof delay !== 'number' || !Number.isInteger(delay) || delay < 0 || delay > 60)
      return null;
    day += delay;
    const no = index + 1;
    result.push({
      no,
      day,
      customers: report?.steps.find((s) => s.stepNo === no)?.customersAtStep ?? null,
    });
  }
  return result;
}

export function endView(endsAt: string | null | undefined, nowMs: number) {
  if (endsAt == null) return null;
  const ms = Date.parse(endsAt);
  if (!Number.isFinite(ms)) return null;
  const date = utcMsToLocal(ms).date;
  return { date: `${date.slice(8, 10)}/${date.slice(5, 7)}`, left: daysLeft(date, nowMs) };
}

export function reportCodeKey(group: 'error' | 'skip', code: string): string {
  const known: readonly string[] =
    group === 'error' ? sendErrorCodeSchema.options : CAMPAIGN_SKIP_REASONS;
  return `${group}.${known.includes(code) ? code : 'unknown'}`;
}

export function rangeState(from: string, to: string): 'ok' | 'incomplete' | 'order' | 'tooLong' {
  if (from === '' && to === '') return 'ok';
  if (from === '' || to === '') return 'incomplete';
  if (from > to) return 'order';
  return (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 > CAMPAIGN_REPORT_MAX_DAYS
    ? 'tooLong'
    : 'ok';
}
