import {
  campaignContinuousConfigSchema,
  campaignEligibilityPreviewBodySchema,
  campaignTriggerSchema,
  checkCampaignEndDate,
  localDateTimeToUtcMs,
  type CampaignTrigger,
  type CampaignTriggerType,
} from '@spamkt/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTINUOUS_KINDS,
  TRIGGERS_BY_KIND,
  addDaysToDate,
  addStep,
  continuousConfig,
  continuousFromConfig,
  dayDiagram,
  daysLeft,
  delayMinutes,
  emptyContinuous,
  endDateBounds,
  endDateError,
  endsAtIso,
  eligibilityBody,
  kindSelectable,
  removeStep,
  sameJson,
  serverFieldError,
  setStep,
  stepDelay,
  triggerBody,
  triggerErrors,
  triggerFromSaved,
  triggerSelectable,
  type ContinuousDraft,
} from '../lib/campaign/continuous';
import { ApiError } from '../lib/api/client';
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
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T01:00:00Z'));
});
afterEach(() => vi.useRealTimers());

function draft(patch: Partial<ContinuousDraft> = {}): ContinuousDraft {
  return { ...emptyContinuous('event'), delayValue: '1', delayUnit: 'hour', ...patch };
}

describe('continuous eligibility and server field errors', () => {
  const scope = { branchId: uid(2), channelAccountId: uid(10), segmentId: '' };
  it.each([
    [undefined, '', null],
    [draft(), '', null],
    [draft({ kind: 'drip', triggerType: 'new_customer' }), '', null],
    [
      emptyContinuous('reactivation'),
      '',
      { kind: 'reactivation', trigger: { type: 'reactivation', inactiveDays: 60 } },
    ],
    [
      emptyContinuous('reactivation'),
      uid(50),
      {
        kind: 'reactivation',
        trigger: { type: 'reactivation', inactiveDays: 60 },
        segmentId: uid(50),
      },
    ],
    [draft({ kind: 'reactivation', triggerType: 'reactivation', inactiveDays: '29' }), '', null],
    [
      draft({ kind: 'drip', triggerType: 'segment_entry' }),
      uid(50),
      { kind: 'drip', trigger: { type: 'segment_entry' }, segmentId: uid(50) },
    ],
    [draft({ kind: 'drip', triggerType: 'segment_entry' }), '', null],
  ] as const)('builds a strict eligibility body for %j / %s', (continuous, segmentId, expected) => {
    const body = eligibilityBody({ ...scope, segmentId, continuous });
    expect(body).toEqual(
      expected === null
        ? null
        : { branchId: scope.branchId, channelAccountId: scope.channelAccountId, ...expected },
    );
    if (body !== null)
      expect(campaignEligibilityPreviewBodySchema.safeParse(body).success).toBe(true);
  });
  it('requires an account for reactivation eligibility', () => {
    expect(
      eligibilityBody({
        ...scope,
        channelAccountId: '',
        continuous: emptyContinuous('reactivation'),
      }),
    ).toBeNull();
  });
  it.each([
    ['TRIGGER_INVALID', 'loai', 'triggerInvalid'],
    ['STEPS_INVALID', 'noi-dung', 'stepsInvalid'],
    ['TEMPLATE_INVALID', 'noi-dung', 'templateInvalid'],
    ['END_DATE_REQUIRED', 'lich', 'endDateRequired'],
    ['END_DATE_INVALID', 'lich', 'endDateInvalid'],
  ] as const)('routes %s to its field step', (code, step, key) => {
    expect(serverFieldError(new ApiError(422, null, 'r', code))).toEqual({ step, key });
  });
  it.each([new ApiError(403, null, 'r'), new Error('x'), null])('does not route %j', (error) => {
    expect(serverFieldError(error)).toBeNull();
  });
});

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
  package_expiring: { type: 'package_expiring', daysBefore: 7 },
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

  it('round-trips a package reminder milestone', () => {
    const restored = triggerFromSaved({ type: 'package_expiring', daysBefore: 1 });
    expect(restored).toMatchObject({ triggerType: 'package_expiring', daysBefore: 1 });
    expect(triggerBody({ ...emptyContinuous('event'), ...restored })).toEqual({
      type: 'package_expiring',
      daysBefore: 1,
    });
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

describe('continuous steps and calendar end dates', () => {
  const steps = (delays: readonly string[]) =>
    delays.map((delayDays) => ({ delayDays, template: 'Chào' }));
  const now = Date.parse('2026-12-01T01:00:00Z');

  it('adds at most five steps, removes down to two and keeps invalid edits unchanged', () => {
    const two = steps(['0', '2']);
    const three = addStep(two);
    expect(three).toEqual([...two, { delayDays: '0', template: '' }]);
    expect(two).toHaveLength(2);
    const five = steps(['0', '1', '2', '3', '4']);
    expect(addStep(five)).toBe(five);
    expect(removeStep(three, 1)).toEqual([two[0], three[2]]);
    expect(removeStep(two, 0)).toBe(two);
    for (const i of [-1, 3, 0.5]) expect(removeStep(three, i)).toBe(three);
    expect(setStep(two, 1, { template: 'Mới' })).toEqual([two[0], { ...two[1], template: 'Mới' }]);
    expect(two[1]?.template).toBe('Chào');
    expect(setStep(two, -1, { template: 'Mới' })).toBe(two);
  });

  it.each([
    ['0', 0],
    ['60', 60],
    ['61', null],
    ['', null],
    ['-1', null],
    ['1.5', null],
    [' 2 ', null],
  ] as const)('parses step delay %j', (input, expected) => {
    expect(stepDelay(input)).toBe(expected);
  });

  it.each([
    [
      ['0', '2'],
      [
        { no: 1, day: 0 },
        { no: 2, day: 2 },
      ],
    ],
    [
      ['3', '0', '7'],
      [
        { no: 1, day: 3 },
        { no: 2, day: 3 },
        { no: 3, day: 10 },
      ],
    ],
    [['0', 'x'], null],
  ] as const)('sums the delays for %j', (input, expected) => {
    expect(dayDiagram(steps(input))).toEqual(expected);
  });

  it.each([
    ['', 'endMissing'],
    ['2026-02-30', 'endMissing'],
    ['2026-12-01', 'endTooEarly'],
    ['2026-12-02', null],
    ['2027-02-28', null],
    ['2027-03-01', 'endTooLate'],
  ] as const)('checks the local end date %j', (date, expected) => {
    expect(endDateError(date, now)).toBe(expected);
  });

  it('uses Vietnam midnight and UTC calendar arithmetic across month and leap-year boundaries', () => {
    expect(endDateBounds(now)).toEqual({ min: '2026-12-02', max: '2027-02-28' });
    const afterMidnight = Date.parse('2026-12-01T17:30:00Z');
    expect(endDateError('2026-12-02', afterMidnight)).toBe('endTooEarly');
    expect(endDateError('2026-12-03', afterMidnight)).toBeNull();
    expect(addDaysToDate('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDaysToDate('2028-02-28', 1)).toBe('2028-02-29');
    expect(endsAtIso('2027-02-25')).toBe('2027-02-25T16:59:00.000Z');
    expect(daysLeft('2027-02-25', now)).toBe(86);
    expect(daysLeft('2026-12-02', afterMidnight)).toBe(0);
  });

  it.each([0, 23 * 60 + 59])(
    'keeps the maximum end date valid at activation minute %i',
    (minute) => {
      const activationAt = localDateTimeToUtcMs('2026-12-01', minute);
      expect(
        checkCampaignEndDate({
          activationAt,
          startsAt: activationAt,
          endsAt: Date.parse(endsAtIso(endDateBounds(now).max)),
        }),
      ).toEqual({ ok: true });
    },
  );

  it('builds one zero-delay message for event/reactivation and numeric delays for drip', () => {
    for (const kind of ['event', 'reactivation'] as const) {
      const c = { ...emptyContinuous(kind), steps: steps(['7', '2']), endDate: '2027-02-25' };
      expect(continuousConfig(c)).toEqual({
        trigger: triggerBody(c),
        steps: [{ delayDays: 0, template: 'Chào' }],
        endsAt: '2027-02-25T16:59:00.000Z',
      });
    }
    const c = { ...emptyContinuous('drip'), steps: steps(['0', '2']), endDate: '2027-02-25' };
    expect(continuousConfig(c)?.steps).toEqual([
      { delayDays: 0, template: 'Chào' },
      { delayDays: 2, template: 'Chào' },
    ]);
    for (const patch of [
      { steps: steps(['0']) },
      { steps: steps(['0', '61']) },
      { endDate: '' },
      { endDate: '2026-12-01' },
      { endDate: '2027-03-01' },
      { delayValue: '0' },
      { steps: [] },
      { steps: steps(['0', '0', '0', '0', '0', '0']) },
    ])
      expect(continuousConfig({ ...c, ...patch })).toBeNull();
  });

  it('restores valid saved steps and local end dates, falling back for malformed steps', () => {
    const saved = {
      trigger: bodies.new_customer,
      steps: [{ delayDays: 2, template: 'Chào' }],
      endsAt: '2027-02-25T16:59:00.000Z',
    };
    expect(continuousFromConfig(saved)).toMatchObject({
      triggerType: 'new_customer',
      steps: steps(['2']),
      endDate: '2027-02-25',
    });
    expect(continuousFromConfig({ ...saved, endsAt: '2027-02-25T17:00:00.000Z' }).endDate).toBe(
      '2027-02-26',
    );
    for (const invalid of [
      null,
      [],
      [{ delayDays: '2', template: 'Chào' }],
      [{ delayDays: 2, template: '{xyz}' }],
    ]) {
      expect(continuousFromConfig({ ...saved, steps: invalid }).steps).toEqual(
        emptyContinuous('event').steps,
      );
    }
    expect(continuousFromConfig({ ...saved, endsAt: null }).endDate).toBe('');
  });

  it('compares nested JSON without relying on object key order and preserves array order', () => {
    expect(
      sameJson(
        { type: 'x', nested: { a: 1, b: [2, null] } },
        { nested: { b: [2, null], a: 1 }, type: 'x' },
      ),
    ).toBe(true);
    expect(sameJson([1, 2], [2, 1])).toBe(false);
    expect(sameJson({ a: null }, { b: null })).toBe(false);
    expect(sameJson(null, {})).toBe(false);
  });
});
