import {
  campaignStepSchema,
  campaignTriggerSchema,
  isCampaignKindAvailable,
  isCampaignTriggerAvailable,
  localDateTimeToUtcMs,
  utcMsToLocal,
  type CampaignTrigger,
  type CampaignTriggerType,
} from '@spamkt/shared';
import { ApiError } from '@/lib/api/client';
import { CONTINUOUS_UI_COMPLETE } from './rollout';

export const CONTINUOUS_KINDS = ['event', 'drip', 'reactivation'] as const;
export type ContinuousKind = (typeof CONTINUOUS_KINDS)[number];
export type CampaignKind = 'broadcast' | ContinuousKind;
export const TRIGGERS_BY_KIND: Readonly<Record<ContinuousKind, readonly CampaignTriggerType[]>> = {
  event: ['appointment_completed', 'birthday', 'new_customer', 'package_expiring'],
  drip: ['appointment_completed', 'birthday', 'new_customer', 'segment_entry'],
  reactivation: ['reactivation'],
};

export const kindSelectable = (kind: CampaignKind): boolean =>
  kind === 'broadcast' || (CONTINUOUS_UI_COMPLETE && isCampaignKindAvailable(kind));
export const triggerSelectable = isCampaignTriggerAvailable;

export type DelayUnit = 'hour' | 'day';
export interface StepDraft {
  delayDays: string;
  template: string;
}
export interface ContinuousDraft {
  kind: ContinuousKind;
  triggerType: CampaignTriggerType;
  serviceMode: 'all' | 'some';
  serviceIds: string[];
  delayValue: string;
  delayUnit: DelayUnit;
  inactiveDays: string;
  /** package_expiring only; 7 when unset. */
  daysBefore?: 7 | 1;
  steps: StepDraft[];
  endDate: string;
}

export type EligibilityBody =
  | {
      kind: 'reactivation';
      branchId: string;
      channelAccountId: string;
      trigger: { type: 'reactivation'; inactiveDays: number };
      segmentId?: string;
    }
  | {
      kind: 'drip';
      branchId: string;
      channelAccountId: string;
      trigger: { type: 'segment_entry' };
      segmentId: string;
    };

export function eligibilityBody(d: {
  branchId: string;
  channelAccountId: string;
  segmentId: string;
  continuous?: ContinuousDraft;
}): EligibilityBody | null {
  if (!d.continuous || !d.channelAccountId.trim()) return null;
  const trigger = triggerBody(d.continuous);
  const scope = { branchId: d.branchId, channelAccountId: d.channelAccountId };
  if (d.continuous.kind === 'reactivation' && trigger?.type === 'reactivation')
    return {
      kind: 'reactivation',
      ...scope,
      trigger,
      ...(d.segmentId ? { segmentId: d.segmentId } : {}),
    };
  if (d.continuous.kind === 'drip' && trigger?.type === 'segment_entry' && d.segmentId)
    return { kind: 'drip', ...scope, trigger, segmentId: d.segmentId };
  return null;
}

const SERVER_FIELDS = {
  TRIGGER_INVALID: { step: 'loai', key: 'triggerInvalid' },
  STEPS_INVALID: { step: 'noi-dung', key: 'stepsInvalid' },
  TEMPLATE_INVALID: { step: 'noi-dung', key: 'templateInvalid' },
  END_DATE_REQUIRED: { step: 'lich', key: 'endDateRequired' },
  END_DATE_INVALID: { step: 'lich', key: 'endDateInvalid' },
} as const;
export type ServerFieldError = (typeof SERVER_FIELDS)[keyof typeof SERVER_FIELDS];
export function serverFieldError(error: unknown): ServerFieldError | null {
  return error instanceof ApiError && Object.hasOwn(SERVER_FIELDS, error.code)
    ? SERVER_FIELDS[error.code as keyof typeof SERVER_FIELDS]
    : null;
}

export function emptyContinuous(kind: ContinuousKind): ContinuousDraft {
  const triggers = TRIGGERS_BY_KIND[kind];
  const triggerType = triggers.find(triggerSelectable) ?? triggers[0]!;
  return {
    kind,
    triggerType,
    serviceMode: 'all',
    serviceIds: [],
    delayValue: '1',
    delayUnit: triggerType === 'appointment_completed' ? 'day' : 'hour',
    inactiveDays: '60',
    steps: Array.from({ length: kind === 'drip' ? 2 : 1 }, () => ({
      delayDays: '0',
      template: '',
    })),
    endDate: '',
  };
}

const INTEGER = /^\d+$/;
export function delayMinutes(c: ContinuousDraft): number | null {
  if (c.triggerType !== 'appointment_completed' && c.triggerType !== 'new_customer') return null;
  if (!INTEGER.test(c.delayValue.trim())) return null;
  const minutes = Number(c.delayValue.trim()) * (c.delayUnit === 'hour' ? 60 : 1440);
  const max = c.triggerType === 'appointment_completed' ? 43200 : 10080;
  return minutes >= 60 && minutes <= max ? minutes : null;
}

export type ContinuousError = 'servicesNone' | 'delayInvalid' | 'inactiveInvalid';
export function triggerErrors(c: ContinuousDraft): ContinuousError[] {
  const errors: ContinuousError[] = [];
  if (c.triggerType === 'appointment_completed' && c.serviceMode === 'some' && !c.serviceIds.length)
    errors.push('servicesNone');
  if (
    (c.triggerType === 'appointment_completed' || c.triggerType === 'new_customer') &&
    delayMinutes(c) === null
  )
    errors.push('delayInvalid');
  if (c.triggerType === 'reactivation') {
    const days = Number(c.inactiveDays.trim());
    if (!Number.isInteger(days) || days < 30 || days > 365) errors.push('inactiveInvalid');
  }
  return errors;
}

export function triggerBody(c: ContinuousDraft): CampaignTrigger | null {
  if (triggerErrors(c).length > 0) return null;
  switch (c.triggerType) {
    case 'appointment_completed':
      return {
        type: 'appointment_completed',
        serviceIds: c.serviceMode === 'all' ? null : c.serviceIds,
        delayMinutes: delayMinutes(c)!,
      };
    case 'birthday':
      return { type: 'birthday' };
    case 'new_customer':
      return { type: 'new_customer', delayMinutes: delayMinutes(c)! };
    case 'segment_entry':
      return { type: 'segment_entry' };
    case 'reactivation':
      return { type: 'reactivation', inactiveDays: Number(c.inactiveDays.trim()) };
    case 'package_expiring':
      return { type: 'package_expiring', daysBefore: c.daysBefore ?? 7 };
  }
}

type SavedTriggerDraft = Pick<
  ContinuousDraft,
  | 'triggerType'
  | 'serviceMode'
  | 'serviceIds'
  | 'delayValue'
  | 'delayUnit'
  | 'inactiveDays'
  | 'daysBefore'
>;
export function triggerFromSaved(raw: unknown): SavedTriggerDraft | null {
  const parsed = campaignTriggerSchema.safeParse(raw);
  if (!parsed.success) return null;
  const trigger = parsed.data;
  const draft: SavedTriggerDraft = {
    triggerType: trigger.type,
    serviceMode: 'all',
    serviceIds: [],
    delayValue: '1',
    delayUnit: 'hour',
    inactiveDays: '60',
  };
  if (trigger.type === 'appointment_completed') {
    draft.serviceMode = trigger.serviceIds === null ? 'all' : 'some';
    draft.serviceIds = trigger.serviceIds ?? [];
  }
  if (trigger.type === 'appointment_completed' || trigger.type === 'new_customer') {
    const days = trigger.delayMinutes % 1440 === 0;
    draft.delayValue = String(trigger.delayMinutes / (days ? 1440 : 60));
    draft.delayUnit = days ? 'day' : 'hour';
  }
  if (trigger.type === 'reactivation') draft.inactiveDays = String(trigger.inactiveDays);
  if (trigger.type === 'package_expiring') draft.daysBefore = trigger.daysBefore;
  return draft;
}

export function addStep(steps: StepDraft[]): StepDraft[] {
  return steps.length < 5 ? [...steps, { delayDays: '0', template: '' }] : steps;
}

const validIndex = (steps: StepDraft[], i: number) =>
  Number.isInteger(i) && i >= 0 && i < steps.length;

export function removeStep(steps: StepDraft[], i: number): StepDraft[] {
  return steps.length <= 2 || !validIndex(steps, i) ? steps : steps.filter((_, n) => n !== i);
}

export function setStep(steps: StepDraft[], i: number, patch: Partial<StepDraft>): StepDraft[] {
  return validIndex(steps, i) ? steps.map((s, n) => (n === i ? { ...s, ...patch } : s)) : steps;
}

export function stepDelay(s: string): number | null {
  if (!INTEGER.test(s)) return null;
  const days = Number(s);
  return Number.isInteger(days) && days >= 0 && days <= 60 ? days : null;
}

export function dayDiagram(steps: StepDraft[]): { no: number; day: number }[] | null {
  const diagram: { no: number; day: number }[] = [];
  let day = 0;
  for (const [i, step] of steps.entries()) {
    const delay = stepDelay(step.delayDays);
    if (delay === null) return null;
    day += delay;
    diagram.push({ no: i + 1, day });
  }
  return diagram;
}

export function addDaysToDate(date: string, n: number): string {
  const day = new Date(`${date}T00:00:00.000Z`);
  day.setUTCDate(day.getUTCDate() + n);
  return day.toISOString().slice(0, 10);
}

export function endDateBounds(nowMs: number): { min: string; max: string } {
  const today = utcMsToLocal(nowMs).date;
  return { min: addDaysToDate(today, 1), max: addDaysToDate(today, 89) };
}

export type EndDateError = 'endMissing' | 'endTooEarly' | 'endTooLate';
export function endDateError(date: string, nowMs: number): EndDateError | null {
  try {
    localDateTimeToUtcMs(date, 0);
  } catch {
    return 'endMissing';
  }
  const { min, max } = endDateBounds(nowMs);
  return date < min ? 'endTooEarly' : date > max ? 'endTooLate' : null;
}

export function endsAtIso(date: string): string {
  return new Date(localDateTimeToUtcMs(date, 23 * 60 + 59)).toISOString();
}

export function daysLeft(date: string, nowMs: number): number {
  return (Date.parse(date) - Date.parse(utcMsToLocal(nowMs).date)) / 86_400_000;
}

export function continuousConfig(c: ContinuousDraft): {
  trigger: CampaignTrigger;
  steps: { delayDays: number; template: string }[];
  endsAt: string;
} | null {
  const trigger = triggerBody(c);
  if (trigger === null || endDateError(c.endDate, Date.now()) !== null) return null;
  const source = c.kind === 'drip' ? c.steps : c.steps.slice(0, 1);
  if (source.length < (c.kind === 'drip' ? 2 : 1) || source.length > 5) return null;
  const steps: { delayDays: number; template: string }[] = [];
  for (const step of source) {
    const delayDays = c.kind === 'drip' ? stepDelay(step.delayDays) : 0;
    if (delayDays === null) return null;
    steps.push({ delayDays, template: step.template });
  }
  return { trigger, steps, endsAt: endsAtIso(c.endDate) };
}

export interface SavedContinuousConfig {
  trigger: unknown;
  steps: unknown;
  endsAt: string | null;
}

export function continuousFromConfig(
  { trigger, steps, endsAt }: SavedContinuousConfig,
  kind: ContinuousKind = 'event',
): Partial<ContinuousDraft> {
  const parsed = campaignStepSchema.array().min(1).max(5).safeParse(steps);
  const ms = endsAt === null ? Number.NaN : Date.parse(endsAt);
  return {
    ...triggerFromSaved(trigger),
    steps: parsed.success
      ? parsed.data.map((s) => ({ ...s, delayDays: String(s.delayDays) }))
      : emptyContinuous(kind).steps,
    endDate: Number.isFinite(ms) ? utcMsToLocal(ms).date : '',
  };
}

/** JSON objects ignore key order; arrays retain their order. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a))
    return Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  if (Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
  );
}
