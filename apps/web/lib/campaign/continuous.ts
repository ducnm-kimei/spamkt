import {
  campaignTriggerSchema,
  isCampaignKindAvailable,
  isCampaignTriggerAvailable,
  type CampaignTrigger,
  type CampaignTriggerType,
} from '@spamkt/shared';
import { CONTINUOUS_UI_COMPLETE } from './rollout';

export const CONTINUOUS_KINDS = ['event', 'drip', 'reactivation'] as const;
export type ContinuousKind = (typeof CONTINUOUS_KINDS)[number];
export type CampaignKind = 'broadcast' | ContinuousKind;
export const TRIGGERS_BY_KIND: Readonly<Record<ContinuousKind, readonly CampaignTriggerType[]>> = {
  event: ['appointment_completed', 'birthday', 'new_customer'],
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
  steps: StepDraft[];
  endDate: string;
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
  }
}

type SavedTriggerDraft = Pick<
  ContinuousDraft,
  'triggerType' | 'serviceMode' | 'serviceIds' | 'delayValue' | 'delayUnit' | 'inactiveDays'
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
  return draft;
}
