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
        ...(saved.daysBefore === undefined ? {} : { daysBefore: saved.daysBefore }),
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
    const atStep = report?.steps.find((s) => s.stepNo === no);
    result.push({
      no,
      day,
      customers: atStep ? atStep.customersAtStep : report ? 0 : null,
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

export function labelCounts(group: 'error' | 'skip', items: { code: string; count: number }[]) {
  const counts = new Map<string, number>();
  for (const { code, count } of items) {
    const key = reportCodeKey(group, code);
    counts.set(key, (counts.get(key) ?? 0) + count);
  }
  return [...counts]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/** Label of an unknown-result code: `sdk_216` is Zalo code 216, `sdk_m3` is -3. */
export function unknownCodeLabel(
  code: string,
): { key: 'unknownCode.sdk'; sdk: string } | { key: 'unknownCode.none' } {
  const match = /^sdk_(m?)(\d+)$/.exec(code);
  return match
    ? { key: 'unknownCode.sdk', sdk: `${match[1] ? '-' : ''}${match[2]}` }
    : { key: 'unknownCode.none' };
}

export function rangeState(from: string, to: string): 'ok' | 'incomplete' | 'order' | 'tooLong' {
  if (from === '' && to === '') return 'ok';
  if (from === '' || to === '') return 'incomplete';
  if (from > to) return 'order';
  return (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 > CAMPAIGN_REPORT_MAX_DAYS
    ? 'tooLong'
    : 'ok';
}
