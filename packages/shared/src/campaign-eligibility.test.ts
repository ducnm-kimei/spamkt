import { describe, expect, it } from 'vitest';
import {
  BOOKING_ATTRIBUTION_WINDOW_MS,
  NEW_CUSTOMER_SOURCES,
  REPLY_ATTRIBUTION_WINDOW_MS,
  attributeReply,
  isCampaignBooking,
  isNewCustomerEligible,
  isReactivationEligible,
  planBirthday,
} from './campaign-eligibility.ts';
import { DAY_MS, HOUR_MS } from './campaign-rules.ts';

const NOW = Date.parse('2026-11-10T03:00:00Z'); // 10:00 VN
type Appointment = Parameters<typeof isReactivationEligible>[0]['appointments'][number];
const done = (elapsed: number): Appointment => ({
  status: 'completed',
  startsAt: NOW - elapsed - HOUR_MS,
  completedAt: NOW - elapsed,
});
const appointment = (status: string, startsAt = NOW + DAY_MS): Appointment => ({
  status,
  startsAt,
  completedAt: null,
});

describe('campaign eligibility constants', () => {
  it.each([
    ['reply window', REPLY_ATTRIBUTION_WINDOW_MS, 259_200_000],
    ['booking window', BOOKING_ATTRIBUTION_WINDOW_MS, 604_800_000],
  ])('%s uses elapsed UTC milliseconds', (_name, actual, expected) => {
    expect(actual).toBe(expected);
  });

  it('limits new-customer sources to the three campaign sources', () => {
    expect(NEW_CUSTOMER_SOURCES).toEqual(['zalo', 'booking', 'manual']);
  });
});

describe('isReactivationEligible', () => {
  it.each<{ name: string; appointments: readonly Appointment[]; expected: boolean }>([
    { name: 'exactly 60 elapsed days', appointments: [done(60 * DAY_MS)], expected: true },
    {
      name: 'one millisecond under 60 days',
      appointments: [done(60 * DAY_MS - 1)],
      expected: false,
    },
    {
      name: 'newest completion last across the merge chain',
      appointments: [done(200 * DAY_MS), done(10 * DAY_MS)],
      expected: false,
    },
    {
      name: 'newest completion first across the merge chain',
      appointments: [done(10 * DAY_MS), done(200 * DAY_MS)],
      expected: false,
    },
    { name: 'no appointments', appointments: [], expected: false },
    {
      name: 'only cancelled and no-show appointments',
      appointments: [appointment('cancelled'), appointment('no_show')],
      expected: false,
    },
    ...['pending', 'proposed', 'confirmed'].map((status) => ({
      name: `future ${status} blocks reactivation`,
      appointments: [done(90 * DAY_MS), appointment(status)],
      expected: false,
    })),
    {
      name: 'proposed with original start one hour ago blocks reactivation',
      appointments: [done(90 * DAY_MS), appointment('proposed', NOW - HOUR_MS)],
      expected: false,
    },
    {
      name: 'proposed with original start one day ago blocks reactivation',
      appointments: [done(90 * DAY_MS), appointment('proposed', NOW - DAY_MS)],
      expected: false,
    },
    {
      name: 'confirmed starting exactly now blocks reactivation',
      appointments: [done(90 * DAY_MS), appointment('confirmed', NOW)],
      expected: false,
    },
    {
      name: 'past confirmed appointment does not block reactivation',
      appointments: [done(90 * DAY_MS), appointment('confirmed', NOW - 1)],
      expected: true,
    },
    ...['checked_in', 'in_progress'].flatMap((status) => [
      {
        name: `past ${status} appointment blocks reactivation`,
        appointments: [done(90 * DAY_MS), appointment(status, NOW - HOUR_MS)],
        expected: false,
      },
      {
        name: `${status} appointment starting exactly now blocks reactivation`,
        appointments: [done(90 * DAY_MS), appointment(status, NOW)],
        expected: false,
      },
      {
        name: `future ${status} appointment blocks reactivation`,
        appointments: [done(90 * DAY_MS), appointment(status, NOW + DAY_MS)],
        expected: false,
      },
    ]),
    ...['cancelled', 'rejected', 'no_show'].map((status) => ({
      name: `ignores ${status} status`,
      appointments: [done(90 * DAY_MS), appointment(status)],
      expected: true,
    })),
    {
      name: 'any completion without completedAt blocks reactivation',
      appointments: [done(90 * DAY_MS), appointment('completed')],
      expected: false,
    },
  ])('$name', ({ appointments, expected }) => {
    expect(isReactivationEligible({ now: NOW, inactiveDays: 60, appointments })).toBe(expected);
  });

  it.each([
    ['2026-11-10T03:00:00Z', false],
    ['2026-11-10T16:59:00Z', true],
  ])('uses elapsed time at the VN date boundary: %s', (now, expected) => {
    expect(
      isReactivationEligible({
        now: Date.parse(now),
        inactiveDays: 30,
        appointments: [{ ...done(0), completedAt: Date.parse('2026-10-11T16:59:00Z') }],
      }),
    ).toBe(expected);
  });

  it.each([30, 365])('accepts inactiveDays = %s', (inactiveDays) => {
    expect(
      isReactivationEligible({
        now: NOW,
        inactiveDays,
        appointments: [done(inactiveDays * DAY_MS)],
      }),
    ).toBe(true);
  });

  it.each([29, 366, 30.5, NaN, Infinity])('rejects inactiveDays = %s', (inactiveDays) => {
    expect(() => isReactivationEligible({ now: NOW, inactiveDays, appointments: [] })).toThrow(
      RangeError,
    );
  });

  it.each([NaN, Infinity, -Infinity])('rejects nonfinite now = %s', (now) => {
    expect(() => isReactivationEligible({ now, inactiveDays: 60, appointments: [] })).toThrow(
      RangeError,
    );
  });
});

describe('planBirthday', () => {
  it.each([
    ['1990-11-10', '2026-11-09T16:59:59.999Z', null],
    ['1990-11-10', '2026-11-09T17:00:00Z', '2026-11-10T01:00:00Z'],
    ['1990-11-10', '2026-11-10T01:00:00Z', '2026-11-10T01:00:00Z'],
    ['1990-11-10', '2026-11-10T12:59:59.999Z', '2026-11-10T01:00:00Z'],
    ['1990-11-10', '2026-11-10T13:00:00Z', null],
    ['1990-11-10', '2026-11-10T17:00:00Z', null],
    ['1992-02-29', '2027-02-28T03:00:00Z', '2027-02-28T01:00:00Z'],
    ['1992-02-29', '2027-03-01T03:00:00Z', null],
    ['1992-02-29', '2028-02-28T03:00:00Z', null],
    ['1992-02-29', '2028-02-29T03:00:00Z', '2028-02-29T01:00:00Z'],
    ['1992-02-29', '2100-02-28T03:00:00Z', '2100-02-28T01:00:00Z'],
    ['1992-02-29', '2000-02-28T03:00:00Z', null],
    ['1992-02-29', '2000-02-29T03:00:00Z', '2000-02-29T01:00:00Z'],
    ['1990-02-28', '2028-02-28T03:00:00Z', '2028-02-28T01:00:00Z'],
    ['1990-02-28', '2028-02-29T03:00:00Z', null],
    ['1990-01-01', '2026-12-31T17:00:00Z', '2027-01-01T01:00:00Z'],
  ])('birth %s at %s anchors at %s', (birthDate, now, anchor) => {
    const expected =
      anchor === null ? null : { year: Number(anchor.slice(0, 4)), anchorAt: Date.parse(anchor) };
    expect(
      planBirthday({ birthDate, now: Date.parse(now), windowStart: '08:00', windowEnd: '20:00' }),
    ).toEqual(expected);
  });

  it.each([
    null,
    '',
    '10/11/1990',
    '1990-13-01',
    '1990-00-10',
    '1990-11-00',
    '1990-11-32',
    '1990-1-10',
  ])('rejects missing or malformed birthDate %s', (birthDate) => {
    expect(
      planBirthday({ birthDate, now: NOW, windowStart: '08:00', windowEnd: '20:00' }),
    ).toBeNull();
  });

  it.each([
    ['10:00', '10:00', null],
    ['20:00', '08:00', null],
    ['11:00', '18:00', Date.parse('2026-11-10T04:00:00Z')],
    ['08:00', '10:00', null],
  ])('respects the configured window %s-%s', (windowStart, windowEnd, anchorAt) => {
    expect(planBirthday({ birthDate: '1990-11-10', now: NOW, windowStart, windowEnd })).toEqual(
      anchorAt === null ? null : { year: 2026, anchorAt },
    );
  });
});

describe('isNewCustomerEligible', () => {
  const base = { merged: false, provisional: false, hasCampaignConversation: true };

  it.each([
    ['zalo', true],
    ['booking', true],
    ['manual', true],
    ['import', false],
    ['zalo_sync', false],
    ['customer_app', false],
    ['', false],
    ['other', false],
  ])('source %s is eligible: %s', (source, expected) => {
    expect(isNewCustomerEligible({ ...base, source })).toBe(expected);
  });

  it.each([
    { name: 'merged customer', source: 'zalo', merged: true, hasCampaignConversation: true },
    {
      name: 'manual customer without a campaign conversation',
      source: 'manual',
      merged: false,
      hasCampaignConversation: false,
    },
  ])('rejects $name', ({ source, merged, hasCampaignConversation }) => {
    expect(isNewCustomerEligible({ ...base, source, merged, hasCampaignConversation })).toBe(false);
  });

  it.each(NEW_CUSTOMER_SOURCES)(
    'rejects a provisional %s customer with a conversation',
    (source) => {
      expect(isNewCustomerEligible({ ...base, source, provisional: true })).toBe(false);
    },
  );
});

type ReplyRecipient = Parameters<typeof attributeReply>[0]['recipients'][number];
const sent = (recipientId: string, sentAt: number): ReplyRecipient => ({
  recipientId,
  conversationId: 'cv1',
  status: 'sent',
  sentAt,
});

describe('attributeReply', () => {
  const base = { conversationId: 'cv1', receivedAt: NOW, text: 'ok em' };

  it.each<{ name: string; recipients: readonly ReplyRecipient[]; expected: string | null }>([
    { name: 'one hour after send', recipients: [sent('r1', NOW - HOUR_MS)], expected: 'r1' },
    { name: 'exactly 72 hours', recipients: [sent('r1', NOW - 72 * HOUR_MS)], expected: 'r1' },
    { name: 'over 72 hours', recipients: [sent('r1', NOW - 72 * HOUR_MS - 1)], expected: null },
    { name: 'send at receivedAt', recipients: [sent('r1', NOW)], expected: null },
    { name: 'send after receivedAt', recipients: [sent('r1', NOW + 1)], expected: null },
    {
      name: 'ignores later send and credits the older one',
      recipients: [sent('future', NOW + 1), sent('older', NOW - HOUR_MS)],
      expected: 'older',
    },
    {
      name: 'another conversation',
      recipients: [{ ...sent('r1', NOW - HOUR_MS), conversationId: 'cv2' }],
      expected: null,
    },
    {
      name: 'null conversation',
      recipients: [{ ...sent('r1', NOW - HOUR_MS), conversationId: null }],
      expected: null,
    },
    ...['pending', 'queued', 'failed', 'skipped'].map((status) => ({
      name: `ignores ${status} recipient`,
      recipients: [{ ...sent('r1', NOW - HOUR_MS), status }],
      expected: null,
    })),
    {
      name: 'sent recipient without sentAt',
      recipients: [{ ...sent('r1', NOW - HOUR_MS), sentAt: null }],
      expected: null,
    },
    {
      name: 'latest campaign recipient last',
      recipients: [
        sent('campaign-1-recipient', NOW - 10 * HOUR_MS),
        sent('campaign-2-recipient', NOW - 2 * HOUR_MS),
      ],
      expected: 'campaign-2-recipient',
    },
    {
      name: 'latest campaign recipient first',
      recipients: [
        sent('campaign-2-recipient', NOW - 2 * HOUR_MS),
        sent('campaign-1-recipient', NOW - 10 * HOUR_MS),
      ],
      expected: 'campaign-2-recipient',
    },
    {
      name: 'newer send in another conversation',
      recipients: [
        sent('older', NOW - 10 * HOUR_MS),
        { ...sent('newer', NOW - 2 * HOUR_MS), conversationId: 'cv2' },
      ],
      expected: 'older',
    },
    {
      name: 'newer failed send',
      recipients: [
        sent('older', NOW - 10 * HOUR_MS),
        { ...sent('newer', NOW - 2 * HOUR_MS), status: 'failed' },
      ],
      expected: 'older',
    },
    {
      name: 'greatest recipient id last on tie',
      recipients: [sent('r1', NOW - HOUR_MS), sent('r2', NOW - HOUR_MS)],
      expected: 'r2',
    },
    {
      name: 'greatest recipient id first on tie',
      recipients: [sent('r2', NOW - HOUR_MS), sent('r1', NOW - HOUR_MS)],
      expected: 'r2',
    },
    {
      name: 'tie uses string comparison',
      recipients: [sent('r10', NOW - HOUR_MS), sent('r2', NOW - HOUR_MS)],
      expected: 'r2',
    },
    { name: 'no recipients', recipients: [], expected: null },
  ])('$name', ({ recipients, expected }) => {
    expect(attributeReply({ ...base, recipients })).toBe(expected);
  });

  it.each([
    ['Dừng', null],
    ['STOP', null],
    ['dừng lại chút nhé em', 'r1'],
    [null, 'r1'],
  ])('text %s credits %s', (text, expected) => {
    expect(attributeReply({ ...base, text, recipients: [sent('r1', NOW - HOUR_MS)] })).toBe(
      expected,
    );
  });

  it.each([NaN, Infinity, -Infinity])('rejects nonfinite receivedAt = %s', (receivedAt) => {
    expect(() => attributeReply({ ...base, receivedAt, text: 'STOP', recipients: [] })).toThrow(
      RangeError,
    );
  });

  it('accepts a sentAt of zero', () => {
    expect(attributeReply({ ...base, receivedAt: HOUR_MS, recipients: [sent('r1', 0)] })).toBe(
      'r1',
    );
  });
});

describe('isCampaignBooking', () => {
  const base = { campaignId: 'campaign-1', linkCampaignId: 'campaign-1', messageSentAt: NOW };

  it.each([
    [0, true],
    [7 * DAY_MS, true],
    [7 * DAY_MS + 1, false],
    [-1, false],
  ])('booking created %s ms after send is attributed: %s', (elapsed, expected) => {
    expect(isCampaignBooking({ ...base, appointmentCreatedAt: NOW + elapsed })).toBe(expected);
  });

  it.each([
    { name: 'no campaign link', linkCampaignId: null, messageSentAt: NOW },
    { name: 'another campaign link', linkCampaignId: 'campaign-2', messageSentAt: NOW },
    { name: 'no sent message', linkCampaignId: 'campaign-1', messageSentAt: null },
  ])('rejects $name', ({ linkCampaignId, messageSentAt }) => {
    expect(
      isCampaignBooking({ ...base, appointmentCreatedAt: NOW, linkCampaignId, messageSentAt }),
    ).toBe(false);
  });

  it('accepts a messageSentAt of zero', () => {
    expect(isCampaignBooking({ ...base, appointmentCreatedAt: DAY_MS, messageSentAt: 0 })).toBe(
      true,
    );
  });
});
