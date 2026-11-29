import {
  campaignContinuousConfigSchema,
  campaignTriggerSchema,
  type CampaignTrigger,
  type CampaignTriggerType,
} from '@spamkt/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTINUOUS_KINDS,
  TRIGGERS_BY_KIND,
  delayMinutes,
  emptyContinuous,
  kindSelectable,
  triggerBody,
  triggerErrors,
  triggerFromSaved,
  triggerSelectable,
  type ContinuousDraft,
} from '../lib/campaign/continuous';
import { uid } from './helpers/api-harness';

const flags = vi.hoisted(() => ({ ui: false, triggers: new Set<string>() }));
vi.mock('../lib/campaign/rollout', () => ({
  get CONTINUOUS_UI_COMPLETE() {
    return flags.ui;
  },
}));
vi.mock('@spamkt/shared', async (orig) => ({
  ...(await orig<typeof import('@spamkt/shared')>()),
  isCampaignKindAvailable: (k: string) => flags.triggers.size > 0 && k !== 'reactivation',
  isCampaignTriggerAvailable: (t: string) => flags.triggers.has(t),
}));
beforeEach(() => {
  flags.ui = false;
  flags.triggers.clear();
});

function draft(patch: Partial<ContinuousDraft> = {}): ContinuousDraft {
  return { ...emptyContinuous('event'), delayValue: '1', delayUnit: 'hour', ...patch };
}

describe('continuous campaign rollout and defaults', () => {
  it.each([
    ['broadcast', false, false, true],
    ['drip', false, true, false],
    ['drip', true, true, true],
    ['drip', true, false, false],
    ['reactivation', true, true, false],
  ] as const)('gates %s with UI %s and producer %s', (kind, ui, producer, expected) => {
    flags.ui = ui;
    if (producer) flags.triggers.add('appointment_completed');
    expect(kindSelectable(kind)).toBe(expected);
  });

  it('uses the first enabled trigger, falling back to the first supported trigger', () => {
    expect(emptyContinuous('event')).toEqual({
      kind: 'event',
      triggerType: 'appointment_completed',
      serviceMode: 'all',
      serviceIds: [],
      delayValue: '1',
      delayUnit: 'day',
      inactiveDays: '60',
      steps: [{ delayDays: '0', template: '' }],
      endDate: '',
    });
    flags.triggers.add('birthday');
    expect(triggerSelectable('birthday')).toBe(true);
    expect(triggerSelectable('new_customer')).toBe(false);
    expect(emptyContinuous('event')).toMatchObject({ triggerType: 'birthday', delayUnit: 'hour' });
    expect(emptyContinuous('drip').steps).toEqual([
      { delayDays: '0', template: '' },
      { delayDays: '0', template: '' },
    ]);
    expect(emptyContinuous('reactivation')).toMatchObject({
      triggerType: 'reactivation',
      inactiveDays: '60',
    });
  });
});

describe('continuous trigger validation', () => {
  it.each([
    ['1', 'hour', 60],
    ['0', 'hour', null],
    ['720', 'hour', 43200],
    ['721', 'hour', null],
    ['30', 'day', 43200],
    ['31', 'day', null],
    ['', 'day', null],
    ['1.5', 'hour', null],
    [' 1 ', 'hour', 60],
    ['-1', 'hour', null],
    ['1e2', 'hour', null],
  ] as const)('checks appointment delay %s %s', (delayValue, delayUnit, expected) => {
    expect(delayMinutes(draft({ delayValue, delayUnit }))).toBe(expected);
  });

  it.each([
    ['168', 'hour', 10080],
    ['7', 'day', 10080],
    ['8', 'day', null],
  ] as const)('checks new customer delay %s %s', (delayValue, delayUnit, expected) => {
    expect(delayMinutes(draft({ triggerType: 'new_customer', delayValue, delayUnit }))).toBe(
      expected,
    );
  });

  it.each(['birthday', 'segment_entry', 'reactivation'] as const)(
    'has no delay for %s',
    (triggerType) => expect(delayMinutes(draft({ triggerType }))).toBeNull(),
  );

  it.each([
    ['29', false],
    ['30', true],
    ['365', true],
    ['366', false],
    ['', false],
    ['60.5', false],
  ] as const)('checks inactive days %s', (inactiveDays, valid) => {
    const c = { ...emptyContinuous('reactivation'), inactiveDays };
    expect(triggerErrors(c)).toEqual(valid ? [] : ['inactiveInvalid']);
    if (!valid) expect(triggerBody(c)).toBeNull();
  });

  it('requires selected services in some mode and ignores stale IDs in all mode', () => {
    const some = draft({ serviceMode: 'some', serviceIds: [] });
    expect(triggerErrors(some)).toEqual(['servicesNone']);
    expect(triggerBody(some)).toBeNull();
    const all = draft({ serviceMode: 'all', serviceIds: [uid(40)] });
    expect(triggerErrors(all)).toEqual([]);
    expect(triggerBody(all)).toEqual({
      type: 'appointment_completed',
      serviceIds: null,
      delayMinutes: 60,
    });
  });

  it('reports service and delay errors together without emitting an invalid body', () => {
    const c = draft({ serviceMode: 'some', delayValue: '0' });
    expect(triggerErrors(c)).toEqual(['servicesNone', 'delayInvalid']);
    expect(triggerBody(c)).toBeNull();
  });
});

const bodies: Record<CampaignTriggerType, CampaignTrigger> = {
  appointment_completed: { type: 'appointment_completed', serviceIds: [uid(40)], delayMinutes: 60 },
  birthday: { type: 'birthday' },
  new_customer: { type: 'new_customer', delayMinutes: 60 },
  segment_entry: { type: 'segment_entry' },
  reactivation: { type: 'reactivation', inactiveDays: 60 },
};
const triggerTypes = Object.keys(bodies) as CampaignTriggerType[];

describe('continuous trigger contracts', () => {
  it.each(triggerTypes)('emits the strict %s trigger shape', (triggerType) => {
    const body = triggerBody(draft({ triggerType, serviceMode: 'some', serviceIds: [uid(40)] }));
    expect(body).toEqual(bodies[triggerType]);
    expect(campaignTriggerSchema.safeParse(body).success).toBe(true);
  });

  it.each(CONTINUOUS_KINDS)('matches the shared trigger table for %s', (kind) => {
    for (const triggerType of triggerTypes) {
      const config = {
        kind,
        trigger: triggerBody(draft({ kind, triggerType })),
        steps: Array.from({ length: kind === 'drip' ? 2 : 1 }, () => ({
          delayDays: 0,
          template: 'Chào {ten_khach}',
        })),
        endsAt: '2026-12-31T16:59:59.000Z',
        ...(triggerType === 'segment_entry' ? { segmentId: uid(6) } : {}),
      };
      expect(campaignContinuousConfigSchema.safeParse(config).success).toBe(
        TRIGGERS_BY_KIND[kind].includes(triggerType),
      );
    }
  });
});

describe('saved continuous triggers', () => {
  it.each([
    [1440, '1', 'day'],
    [90, '1.5', 'hour'],
    [60, '1', 'hour'],
  ] as const)('restores %i minutes without rounding', (minutes, delayValue, delayUnit) => {
    const restored = triggerFromSaved({
      type: 'appointment_completed',
      serviceIds: null,
      delayMinutes: minutes,
    });
    expect(restored).toEqual({
      triggerType: 'appointment_completed',
      serviceMode: 'all',
      serviceIds: [],
      delayValue,
      delayUnit,
      inactiveDays: '60',
    });
    if (minutes === 90) {
      expect(triggerErrors({ ...emptyContinuous('event'), ...restored })).toEqual(['delayInvalid']);
    }
  });

  it('restores selected services and reactivation days', () => {
    expect(triggerFromSaved(bodies.appointment_completed)).toMatchObject({
      serviceMode: 'some',
      serviceIds: [uid(40)],
    });
    expect(triggerFromSaved({ type: 'reactivation', inactiveDays: 120 })).toMatchObject({
      triggerType: 'reactivation',
      inactiveDays: '120',
    });
  });

  it.each([{ type: 'x' }, null, { type: 'birthday', delayMinutes: 60 }])(
    'rejects invalid or non-strict saved trigger %j',
    (raw) => expect(triggerFromSaved(raw)).toBeNull(),
  );
});
