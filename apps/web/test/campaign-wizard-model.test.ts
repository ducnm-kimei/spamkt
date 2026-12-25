import { campaignContinuousCreateSchema, campaignContinuousPatchSchema } from '@spamkt/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyContinuous, type ContinuousKind } from '../lib/campaign/continuous';
import {
  campaignBranches,
  canSaveDraft,
  confirmMode,
  createBody,
  createCampaignBody,
  draftFromCampaign,
  draftStartsAt,
  emptyWizardDraft,
  firstInvalidStep,
  insertVariable,
  localToday,
  nextStep,
  patchBody,
  patchCampaignBody,
  prevStep,
  previewMessage,
  savedFromCampaign,
  savedFields,
  sendWindowOf,
  startsAtIso,
  stepErrors,
  timeOptions,
  WIZARD_STEPS,
  wizardReducer,
  type SavedCampaign,
  type WizardDraft,
} from '../lib/campaign/wizard';
import { ownerMe, uid } from './helpers/api-harness';

const NONE = { all: false, branchIds: [] as string[], assigned: false, own: false };
const ALL = { ...NONE, all: true };
const Q1 = { ...NONE, branchIds: [uid(2)] };
const Q3 = { ...NONE, branchIds: [uid(3)] };
// 2026-12-01 08:00 local (Asia/Ho_Chi_Minh).
const NOW = Date.parse('2026-12-01T01:00:00Z');
const DEFAULT_WINDOW = sendWindowOf(null);
const ctx = { nowMs: NOW, window: DEFAULT_WINDOW };

const valid: WizardDraft = {
  name: 'Tri ân tháng 12',
  branchId: uid(2),
  channelAccountId: uid(5),
  segmentId: uid(6),
  template: 'Chào {ten_khach}',
  startDate: '2026-12-01',
  startTime: '09:00',
};
const saved: SavedCampaign = {
  id: uid(7),
  version: 3,
  name: 'A',
  segmentId: uid(6),
  template: 'Chào {ten_khach}',
  startsAt: null,
};
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe('campaign wizard: time', () => {
  it('lists the default send window in 30-minute slots', () => {
    const slots = timeOptions(DEFAULT_WINDOW);
    expect(slots).toHaveLength(24);
    expect(slots[0]).toBe('08:00');
    expect(slots.at(-1)).toBe('19:30');
  });
  it.each([
    [{ start: '08:15', end: '09:00' }, ['08:30']],
    [{ start: '10:00', end: '10:00' }, []],
  ])('rounds the start up and stops before the end for %j', (window, expected) => {
    expect(timeOptions(window)).toEqual(expected);
  });
  it('converts local date and time to a UTC ISO string', () => {
    expect(startsAtIso('2026-12-01', '09:00')).toBe('2026-12-01T02:00:00.000Z');
  });
  it.each([
    ['2026-02-30', '09:00'],
    ['2026-12-01', '24:00'],
    ['', '09:00'],
    ['2026-12-01', ''],
  ])('returns null for %s %s', (date, time) => {
    expect(startsAtIso(date, time)).toBeNull();
  });
  it('gives the local date of now', () => {
    expect(localToday(Date.parse('2026-12-01T23:30:00Z'))).toBe('2026-12-02');
  });
  it('defaults the window when settings are unknown', () => {
    expect(DEFAULT_WINDOW).toEqual({ start: '08:00', end: '20:00' });
    expect(sendWindowOf({ sendWindowStart: '09:00', sendWindowEnd: '17:00' })).toEqual({
      start: '09:00',
      end: '17:00',
    });
  });
});

describe('campaign wizard: schedule step', () => {
  const lich = (startDate: string, startTime: string, c = ctx) =>
    stepErrors('lich', { ...valid, startDate, startTime }, c);
  const early = { nowMs: Date.parse('2026-11-30T00:00:00Z'), window: DEFAULT_WINDOW };

  it.each([
    ['07:59', ['startOutsideWindow']],
    ['08:00', []],
    ['19:59', []],
    ['20:00', ['startOutsideWindow']],
  ])('checks %s against the default window', (time, expected) => {
    expect(lich('2026-12-02', time, early)).toEqual(expected);
  });
  it('uses the local day across UTC midnight', () => {
    // 2026-12-02 06:30 local = 2026-12-01T23:30Z.
    expect(lich('2026-12-02', '06:30')).toEqual(['startOutsideWindow']);
  });
  it('rejects a start at now and accepts one minute later', () => {
    expect(lich('2026-12-01', '08:00')).toEqual(['startPast']);
    expect(lich('2026-12-01', '08:01')).toEqual([]);
  });
  it('uses the tenant window', () => {
    expect(
      lich('2026-12-02', '08:30', { ...early, window: { start: '09:00', end: '17:00' } }),
    ).toEqual(['startOutsideWindow']);
  });
  it('reports a missing time', () => {
    expect(lich('2026-12-02', '')).toEqual(['startMissing']);
    expect(lich('2026-02-30', '09:00')).toEqual(['startMissing']);
  });
  it('gives startsAt only when the schedule step is valid', () => {
    expect(draftStartsAt(valid, ctx)).toBe('2026-12-01T02:00:00.000Z');
    expect(draftStartsAt({ ...valid, startTime: '07:00' }, ctx)).toBeUndefined();
    expect(draftStartsAt({ ...valid, startTime: '' }, ctx)).toBeUndefined();
    expect(draftStartsAt({ ...valid, startDate: '', startTime: '' }, ctx)).toBeNull();
  });
});

describe('campaign wizard: content step', () => {
  it.each([
    ['', ['templateEmpty']],
    ['{ten}', ['templateVariable']],
    ['a'.repeat(1001), ['templateTooLong']],
    ['Gọi 0912345678', ['templatePhone']],
    ['Chào {ten_khach}', []],
  ])('validates template %#', (template, expected) => {
    expect(stepErrors('noi-dung', { ...valid, template }, ctx)).toEqual(expected);
  });
  it('checks name, branch and account in the type step', () => {
    expect(stepErrors('loai', valid, ctx)).toEqual([]);
    expect(
      stepErrors('loai', { ...valid, name: '   ', branchId: '', channelAccountId: '' }, ctx),
    ).toEqual(['name', 'branch', 'account']);
    expect(stepErrors('loai', { ...valid, name: 'a'.repeat(121) }, ctx)).toEqual(['name']);
    expect(stepErrors('loai', { ...valid, name: '\u1EA1'.repeat(120) }, ctx)).toEqual([]);
    expect(stepErrors('doi-tuong', { ...valid, segmentId: '' }, ctx)).toEqual(['segment']);
    expect(stepErrors('xac-nhan', emptyWizardDraft(''), ctx)).toEqual([]);
  });
});

describe('campaign wizard: template editing and preview', () => {
  it('inserts a variable at the caret', () => {
    expect(insertVariable('Chào ', 5, 5, 'ten_khach')).toEqual({
      text: 'Chào {ten_khach}',
      caret: 16,
    });
  });
  it('replaces a selection and clamps out-of-range positions', () => {
    expect(insertVariable('Chào chị', 0, 4, 'co_so')).toEqual({ text: '{co_so} chị', caret: 7 });
    expect(insertVariable('Chào chị', 4, 0, 'co_so')).toEqual({ text: '{co_so} chị', caret: 7 });
    expect(insertVariable('Chào chị', 99, 99, 'co_so')).toEqual({
      text: 'Chào chị{co_so}',
      caret: 15,
    });
  });
  const vars = { customerName: null, branchName: 'Q1', linkLabel: '[link]' };
  it('renders a preview with the fallback name', () => {
    expect(previewMessage('Chào {ten_khach} tại {co_so}', vars)).toBe('Chào Quý khách tại Q1');
  });
  it('never greets with a phone, shows the link label, and gives null when invalid', () => {
    expect(previewMessage('Chào {ten_khach}', { ...vars, customerName: '0912345678' })).toBe(
      'Chào Quý khách',
    );
    expect(previewMessage('Đặt lịch: {link_dat_lich}', vars)).toContain('[link]');
    expect(previewMessage('{ten}', vars)).toBeNull();
  });
});

describe('campaign wizard: draft state', () => {
  it.each([
    ['2026-12-02T02:00:00.000Z', '2026-12-02', '09:00'],
    ['2026-12-01T23:30:00.000Z', '2026-12-02', '06:30'],
    [null, '', ''],
    ['x', '', ''],
  ])('prefills a campaign starting at %s in Vietnam time', (startsAt, startDate, startTime) => {
    const campaign = {
      ...saved,
      branchId: uid(2),
      channelAccountId: uid(5),
      startsAt,
      kind: 'broadcast' as const,
      trigger: null,
    };
    expect(draftFromCampaign(campaign)).toEqual({
      name: saved.name,
      branchId: uid(2),
      channelAccountId: uid(5),
      segmentId: saved.segmentId,
      template: saved.template,
      startDate,
      startTime,
    });
  });
  it('takes a separate saved snapshot with the current version and editable fields', () => {
    const campaign = {
      ...saved,
      branchId: uid(2),
      channelAccountId: uid(5),
      kind: 'broadcast' as const,
      trigger: null,
    };
    const snapshot = savedFromCampaign(campaign);
    expect(snapshot).toEqual(saved);
    expect(snapshot).not.toBe(campaign);
    expect(savedFields(campaign)).toEqual({
      name: saved.name,
      segmentId: saved.segmentId,
      template: saved.template,
      startDate: '',
      startTime: '',
    });
    expect(patchBody(snapshot, draftFromCampaign(campaign), null)).toBeNull();
  });
  it('normalizes nullable continuous fields to empty wizard values', () => {
    const continuous = {
      id: uid(8),
      version: 4,
      name: 'Continuous',
      segmentId: null,
      template: null,
      startsAt: null,
    } as unknown as Parameters<typeof savedFromCampaign>[0];

    expect(savedFromCampaign(continuous)).toEqual({
      id: continuous.id,
      version: continuous.version,
      name: continuous.name,
      segmentId: '',
      template: '',
      startsAt: null,
    });
    const fields = savedFields(continuous);
    expect(fields).toEqual({
      name: 'Continuous',
      segmentId: '',
      template: '',
      startDate: '',
      startTime: '',
    });
    expect(stepErrors('doi-tuong', { ...valid, ...fields }, ctx)).toEqual(['segment']);
    expect(stepErrors('noi-dung', { ...valid, ...fields }, ctx)).toEqual(['templateEmpty']);
  });
  it('clears account and segment when the branch changes', () => {
    const next = wizardReducer(valid, { type: 'branch', branchId: uid(3) });
    expect(next).toEqual({ ...valid, branchId: uid(3), channelAccountId: '', segmentId: '' });
  });
  it('keeps the same object for the same branch', () => {
    expect(wizardReducer(valid, { type: 'branch', branchId: uid(2) })).toBe(valid);
  });
  it('applies a patch and resets', () => {
    expect(wizardReducer(valid, { type: 'set', patch: { name: 'B' } }).name).toBe('B');
    const empty = emptyWizardDraft(uid(2));
    expect(wizardReducer(valid, { type: 'reset', draft: empty })).toBe(empty);
  });
  it.each([
    [ALL, [uid(2), uid(3)]],
    [Q1, [uid(2)]],
    [undefined, []],
  ])('lists branches covered by campaign.create %j', (scope, ids) => {
    const me = {
      branches: ownerMe.branches,
      permissions: (scope ? { 'campaign.create': scope } : {}) as Record<string, typeof NONE>,
    };
    expect(campaignBranches(me).map((b) => b.id)).toEqual(ids);
  });
});

describe('campaign wizard: continuous draft', () => {
  it('selects a continuous kind, preserves the same kind, and drops the key for broadcast', () => {
    expect(wizardReducer(valid, { type: 'kind', kind: 'broadcast' })).toBe(valid);
    const event = wizardReducer(valid, { type: 'kind', kind: 'event' });
    expect(event).toEqual({ ...valid, continuous: emptyContinuous('event') });
    expect(wizardReducer(event, { type: 'kind', kind: 'event' })).toBe(event);
    const drip = wizardReducer(event, { type: 'kind', kind: 'drip' });
    expect(drip.continuous).toEqual(emptyContinuous('drip'));
    expect(wizardReducer(drip, { type: 'kind', kind: 'broadcast' })).toEqual(valid);
    expect(wizardReducer(drip, { type: 'kind', kind: 'broadcast' })).not.toHaveProperty(
      'continuous',
    );
    expect(emptyWizardDraft(uid(2))).not.toHaveProperty('continuous');
  });

  it('patches only an existing continuous draft', () => {
    const action = { type: 'continuous', patch: { delayValue: '2' } } as const;
    expect(wizardReducer(valid, action)).toBe(valid);
    const continuous = emptyContinuous('event');
    const event = { ...valid, continuous };
    expect(wizardReducer(event, action)).toEqual({
      ...event,
      continuous: { ...continuous, delayValue: '2' },
    });
    expect(continuous.delayValue).toBe('1');
  });

  it('clears selected services with the branch while retaining the other trigger fields', () => {
    const event = {
      ...valid,
      continuous: {
        ...emptyContinuous('event'),
        triggerType: 'appointment_completed' as const,
        serviceMode: 'some' as const,
        serviceIds: [uid(40)],
      },
    };
    expect(wizardReducer(event, { type: 'branch', branchId: uid(3) })).toEqual({
      ...event,
      branchId: uid(3),
      channelAccountId: '',
      segmentId: '',
      continuous: { ...event.continuous, serviceIds: [] },
    });
    expect(wizardReducer(event, { type: 'branch', branchId: valid.branchId })).toBe(event);
  });

  it('appends trigger errors after the existing basics errors', () => {
    const continuous = {
      ...emptyContinuous('event'),
      triggerType: 'appointment_completed' as const,
      delayUnit: 'day' as const,
      serviceMode: 'some' as const,
    };
    expect(stepErrors('loai', { ...valid, continuous }, ctx)).toEqual(['servicesNone']);
    expect(
      stepErrors(
        'loai',
        {
          ...valid,
          name: '',
          continuous: { ...continuous, serviceMode: 'all', delayValue: '0' },
        },
        ctx,
      ),
    ).toEqual(['name', 'delayInvalid']);
  });

  it('requires a segment only for segment entry in a continuous draft', () => {
    const drip = { ...emptyContinuous('drip'), triggerType: 'segment_entry' as const };
    expect(stepErrors('doi-tuong', { ...valid, segmentId: '', continuous: drip }, ctx)).toEqual([
      'segment',
    ]);
    expect(stepErrors('doi-tuong', { ...valid, continuous: drip }, ctx)).toEqual([]);
    for (const kind of ['event', 'reactivation'] as const) {
      expect(
        stepErrors(
          'doi-tuong',
          { ...valid, segmentId: '', continuous: emptyContinuous(kind) },
          ctx,
        ),
      ).toEqual([]);
    }
  });

  it('restores a drip DTO trigger over its defaults and normalizes nullable broadcast fields', () => {
    const campaign = {
      ...saved,
      branchId: valid.branchId,
      channelAccountId: valid.channelAccountId,
      kind: 'drip' as const,
      trigger: { type: 'new_customer', delayMinutes: 1440 },
      segmentId: null,
      template: null,
    };
    expect(draftFromCampaign(campaign)).toEqual({
      ...emptyWizardDraft(valid.branchId),
      name: saved.name,
      channelAccountId: valid.channelAccountId,
      continuous: {
        ...emptyContinuous('drip'),
        triggerType: 'new_customer',
        delayValue: '1',
        delayUnit: 'day',
      },
    });
    expect(draftFromCampaign({ ...campaign, trigger: { type: 'x' } }).continuous).toEqual(
      emptyContinuous('drip'),
    );
  });
});

describe('campaign wizard: navigation', () => {
  it('finds the first invalid step', () => {
    expect(firstInvalidStep({ ...valid, name: '' }, ctx, 'xac-nhan')).toBe('loai');
    expect(firstInvalidStep(valid, ctx, 'xac-nhan')).toBeNull();
    expect(firstInvalidStep({ ...valid, startTime: '' }, ctx, 'noi-dung')).toBeNull();
    expect(firstInvalidStep({ ...valid, startTime: '' }, ctx, 'xac-nhan')).toBe('lich');
  });
  it('moves between active steps', () => {
    expect(nextStep('doi-tuong', ['loai', 'doi-tuong'])).toBeNull();
    expect(nextStep('loai', WIZARD_STEPS)).toBe('doi-tuong');
    expect(prevStep('loai', WIZARD_STEPS)).toBeNull();
    expect(prevStep('lich', ['loai', 'lich'])).toBe('loai');
  });
  it('allows saving a draft without a schedule', () => {
    expect(canSaveDraft({ ...valid, startTime: '' }, ctx)).toBe(true);
    expect(canSaveDraft({ ...valid, segmentId: '' }, ctx)).toBe(false);
  });
});

describe('campaign wizard: request bodies', () => {
  it('builds the create body', () => {
    expect(createBody({ ...valid, name: ' Tri ân ' }, null)).toEqual({
      name: 'Tri ân',
      branchId: uid(2),
      channelAccountId: uid(5),
      segmentId: uid(6),
      template: 'Chào {ten_khach}',
      startsAt: null,
      kind: 'broadcast',
    });
  });
  const draft = { ...valid, name: 'A' };
  it.each([
    ['unchanged', draft, null, null],
    ['name with spaces', { ...draft, name: ' A ' }, null, null],
    ['template', { ...draft, template: 'Xin chào' }, null, { version: 3, template: 'Xin chào' }],
    [
      'startsAt',
      draft,
      '2026-12-01T02:00:00.000Z',
      { version: 3, startsAt: '2026-12-01T02:00:00.000Z' },
    ],
  ])('patch body: %s', (_, d, startsAt, expected) => {
    expect(patchBody(saved, d, startsAt)).toEqual(expected);
  });
  it('sends the audience options only when they differ from the saved ones', () => {
    const options = {
      messageFirst: true,
      includeOpenConversations: false,
      includeRecentContacts: false,
      lookupUnknown: false,
    };
    const d = { ...draft, audienceOptions: options };
    expect(patchBody(saved, d, undefined)).toEqual({ version: 3, audienceOptions: options });
    expect(patchBody({ ...saved, audienceOptions: options }, d, undefined)).toBeNull();
    expect(createBody({ ...valid, audienceOptions: options }, null)).toMatchObject({
      audienceOptions: options,
    });
    expect(createBody(valid, null)).not.toHaveProperty('audienceOptions');
  });
  it('treats the same instant in another format as unchanged', () => {
    const at = { ...saved, startsAt: '2026-12-01T09:00:00+07:00' };
    expect(patchBody(at, draft, '2026-12-01T02:00:00.000Z')).toBeNull();
    expect(patchBody(at, draft, null)).toEqual({ version: 3, startsAt: null });
  });
  it('keeps the saved start time while the typed one is invalid', () => {
    const at = { ...saved, startsAt: '2026-12-01T02:00:00.000Z' };
    expect(patchBody(at, draft, undefined)).toBeNull();
    expect(patchBody(at, { ...draft, template: 'X' }, undefined)).toEqual({
      version: 3,
      template: 'X',
    });
    expect(createBody(valid, undefined).startsAt).toBeNull();
  });
});

describe('campaign wizard: continuous content and persistence', () => {
  function continuousDraft(kind: ContinuousKind = 'event'): WizardDraft {
    const continuous = emptyContinuous(kind);
    return {
      ...valid,
      segmentId: '',
      template: '',
      startDate: '',
      startTime: '',
      continuous: {
        ...continuous,
        endDate: '2027-02-25',
        steps: continuous.steps.map((s) => ({ ...s, template: 'Chào {ten_khach}' })),
      },
    };
  }
  function snapshot(d: WizardDraft): SavedCampaign {
    const body = createCampaignBody(d, null);
    if (body.kind === 'broadcast') throw new Error('Expected continuous body');
    return {
      ...saved,
      name: d.name,
      segmentId: d.segmentId,
      template: '',
      config: { trigger: body.trigger, steps: body.steps, endsAt: body.endsAt },
    };
  }

  it.each(['event', 'drip', 'reactivation'] as const)('creates a strict %s draft body', (kind) => {
    const d = continuousDraft(kind);
    if (kind === 'event') d.continuous!.triggerType = 'birthday';
    if (kind === 'drip') {
      d.segmentId = uid(6);
      d.continuous!.triggerType = 'segment_entry';
      d.continuous!.steps[1]!.delayDays = '2';
    }
    const body = createCampaignBody({ ...d, name: ' Chăm sóc ' }, '2026-12-01T02:00:00Z');
    expect(campaignContinuousCreateSchema.safeParse(body).success).toBe(true);
    expect(body).toEqual({
      name: 'Chăm sóc',
      branchId: valid.branchId,
      channelAccountId: valid.channelAccountId,
      kind,
      ...(kind === 'drip' ? { segmentId: uid(6) } : {}),
      trigger:
        kind === 'drip'
          ? { type: 'segment_entry' }
          : kind === 'reactivation'
            ? { type: 'reactivation', inactiveDays: 60 }
            : { type: 'birthday' },
      steps:
        kind === 'drip'
          ? [
              { delayDays: 0, template: 'Chào {ten_khach}' },
              { delayDays: 2, template: 'Chào {ten_khach}' },
            ]
          : [{ delayDays: 0, template: 'Chào {ten_khach}' }],
      endsAt: '2027-02-25T16:59:00.000Z',
    });
    expect(body).not.toHaveProperty('startsAt');
    expect(body).not.toHaveProperty('template');
  });

  it('preserves the broadcast request builders', () => {
    expect(createCampaignBody(valid, null)).toEqual(createBody(valid, null));
    expect(patchCampaignBody(saved, valid, null)).toEqual(patchBody(saved, valid, null));
  });

  it('requires valid content, delays and an end date before saving continuous drafts', () => {
    const event = continuousDraft();
    expect(canSaveDraft(event, ctx)).toBe(true);
    expect(stepErrors('lich', event, ctx)).toEqual([]);
    expect(stepErrors('noi-dung', { ...event, continuous: emptyContinuous('event') }, ctx)).toEqual(
      ['templateEmpty'],
    );
    const drip = continuousDraft('drip');
    const c = drip.continuous!;
    expect(
      stepErrors(
        'noi-dung',
        {
          ...drip,
          continuous: { ...c, steps: [c.steps[0]!, { delayDays: '0', template: '{xyz}' }] },
        },
        ctx,
      ),
    ).toEqual(['templateVariable']);
    for (const steps of [[c.steps[0]!], [c.steps[0]!, { delayDays: '61', template: '' }]]) {
      expect(stepErrors('noi-dung', { ...drip, continuous: { ...c, steps } }, ctx)).toEqual([
        'stepDelay',
      ]);
    }
    const noEnd = { ...event, continuous: { ...event.continuous!, endDate: '' } };
    expect(stepErrors('lich', noEnd, ctx)).toEqual(['endMissing']);
    expect(canSaveDraft(noEnd, ctx)).toBe(false);
    expect(() => createCampaignBody(noEnd, null)).toThrow();
    expect(canSaveDraft({ ...event, name: '' }, ctx)).toBe(false);
  });

  it('patches only changed continuous fields using the stored version', () => {
    const d = continuousDraft();
    d.continuous = {
      ...d.continuous!,
      triggerType: 'appointment_completed',
      delayUnit: 'day',
    };
    const s = snapshot(d);
    const c = d.continuous!;
    expect(patchCampaignBody(s, d, null)).toBeNull();
    const cases = [
      [
        { ...d, name: ' Mới ' },
        { version: 3, name: 'Mới' },
      ],
      [
        { ...d, continuous: { ...c, delayValue: '2' } },
        {
          version: 3,
          trigger: { type: 'appointment_completed', serviceIds: null, delayMinutes: 2880 },
        },
      ],
      [
        { ...d, continuous: { ...c, endDate: '2027-02-26' } },
        { version: 3, endsAt: '2027-02-26T16:59:00.000Z' },
      ],
    ] as const;
    for (const [draft, expected] of cases) {
      const body = patchCampaignBody(s, draft, undefined);
      expect(body).toEqual(expected);
      expect(campaignContinuousPatchSchema.safeParse(body).success).toBe(true);
    }
    const reordered = {
      ...s,
      config: {
        ...s.config!,
        trigger: { delayMinutes: 1440, serviceIds: null, type: 'appointment_completed' },
        endsAt: '2027-02-25T08:00:00Z',
      },
    };
    expect(patchCampaignBody(reordered, d, '2026-12-02T02:00:00Z')).toBeNull();
    const clear = patchCampaignBody({ ...s, segmentId: uid(6) }, d, null);
    expect(clear).toEqual({ version: 3, segmentId: null });
    expect(campaignContinuousPatchSchema.safeParse(clear).success).toBe(true);
    expect(() => patchCampaignBody(s, { ...d, continuous: { ...c, endDate: '' } }, null)).toThrow();
  });

  it('patches changed drip steps without leaking broadcast fields', () => {
    const d = continuousDraft('drip');
    const s = snapshot(d);
    const c = d.continuous!;
    const changed = {
      ...d,
      continuous: { ...c, steps: [c.steps[0]!, { ...c.steps[1]!, delayDays: '2' }] },
    };
    const body = patchCampaignBody(s, changed, '2026-12-02T02:00:00Z');
    expect(body).toEqual({
      version: 3,
      steps: [
        { delayDays: 0, template: 'Chào {ten_khach}' },
        { delayDays: 2, template: 'Chào {ten_khach}' },
      ],
    });
    expect(campaignContinuousPatchSchema.safeParse(body).success).toBe(true);
  });

  it.each([
    ['2027-02-25T16:59:00.000Z', '2027-02-25'],
    ['2027-02-25T17:00:00.000Z', '2027-02-26'],
  ])('restores content and the local end date for %s', (endsAt, endDate) => {
    const d = continuousDraft('drip');
    const s = snapshot(d);
    const config = {
      trigger: { type: 'appointment_completed', serviceIds: null, delayMinutes: 1440 },
      steps: [
        { delayDays: 3, template: 'Một' },
        { delayDays: 7, template: 'Hai' },
      ],
      endsAt,
    };
    const campaign = {
      ...s,
      branchId: d.branchId,
      channelAccountId: d.channelAccountId,
      kind: 'drip' as const,
      ...config,
    };
    const restored = draftFromCampaign(campaign);
    const expected = {
      ...d.continuous!,
      triggerType: 'appointment_completed',
      serviceMode: 'all',
      serviceIds: [],
      delayValue: '1',
      delayUnit: 'day',
      endDate,
      steps: [
        { delayDays: '3', template: 'Một' },
        { delayDays: '7', template: 'Hai' },
      ],
    };
    expect(restored.continuous).toEqual(expected);
    const saved = savedFromCampaign(campaign);
    expect(saved.config).toEqual(config);
    expect(wizardReducer(d, { type: 'load', saved }).continuous).toEqual(expected);
  });
});

describe('campaign wizard: confirm mode', () => {
  const me = (scope?: typeof NONE) => ({
    permissions: (scope ? { 'campaign.approve': scope } : {}) as Record<string, typeof NONE>,
  });
  it.each([
    ['approve all', me(ALL), { approvalRequired: true }, 'schedule'],
    ['branch, settings unknown', me(Q1), null, 'submit'],
    ['branch, approval off', me(Q1), { approvalRequired: false }, 'schedule'],
    ['other branch, approval off', me(Q3), { approvalRequired: false }, 'submit'],
    ['no approve', me(), { approvalRequired: false }, 'submit'],
    ['branch, approval on', me(Q1), { approvalRequired: true }, 'submit'],
  ])('%s', (_, m, settings, expected) => {
    expect(confirmMode(m, settings, uid(2))).toBe(expected);
  });
});
