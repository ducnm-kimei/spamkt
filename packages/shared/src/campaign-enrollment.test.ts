import { describe, expect, it } from 'vitest';
import {
  ENROLLMENT_STOP_REASONS,
  appointmentSourceMatches,
  decideEnrollmentStop,
  enrollmentSourceKey,
  packageStillDue,
  parsePackageSourceKey,
  planEnrollment,
  wasRunningAt,
} from './campaign-enrollment.ts';
import type { CampaignStatus } from './campaign-status.ts';

const E = Date.UTC(2026, 10, 10, 3);
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

describe('enrollmentSourceKey', () => {
  it('uses a year-specific key for birthdays', () => {
    expect(enrollmentSourceKey({ trigger: 'birthday', year: 2026 })).toBe('birthday:2026');
  });

  it.each(['new_customer', 'segment_entry', 'appointment_completed', 'reactivation'] as const)(
    'uses one customer key for %s',
    (trigger) => {
      expect(enrollmentSourceKey({ trigger })).toBe('customer');
    },
  );

  it.each([26, 2026.5, 10000])('rejects birthday year %s', (year) => {
    expect(() => enrollmentSourceKey({ trigger: 'birthday', year })).toThrow(RangeError);
  });

  it('lists the persisted stop reasons in ERD order', () => {
    expect(ENROLLMENT_STOP_REASONS).toEqual([
      'opted_out',
      'replied',
      'booked',
      'left_segment',
      'merged',
      'appointment_reverted',
      'rebooked',
      'campaign_ended',
      'campaign_cancelled',
      'steps_changed',
      'package_changed',
    ]);
  });
});

describe('package_expiring source key', () => {
  const packageId = '0190A000-0000-7000-8000-0000000000AB';

  it.each([7, 1] as const)('keys one reminder per package and mark %i', (daysBefore) => {
    const key = enrollmentSourceKey({ trigger: 'package_expiring', packageId, daysBefore });
    expect(key).toBe(`package:${packageId.toLowerCase()}:${daysBefore}`);
    expect(parsePackageSourceKey(key)).toEqual({
      packageId: packageId.toLowerCase(),
      daysBefore,
    });
  });

  it.each([
    'customer',
    'birthday:2026',
    'package:',
    'package:abc:7',
    `package:${packageId}:7`,
    `package:${packageId.toLowerCase()}:2`,
    `package:${packageId.toLowerCase()}:7:x`,
    ` package:${packageId.toLowerCase()}:1`,
  ])('rejects %j', (key) => {
    expect(parsePackageSourceKey(key)).toBeNull();
  });
});

describe('packageStillDue', () => {
  const vnToday = '2026-12-23';
  const on = (days: number) => new Date(Date.UTC(2026, 11, 23 + days)).toISOString().slice(0, 10);

  it.each([
    [7, -1, false],
    [7, 0, true],
    [7, 7, true],
    [7, 8, false],
    [1, -1, false],
    [1, 0, true],
    [1, 1, true],
    [1, 2, false],
  ] as const)('mark %i with %i days left is due: %s', (daysBefore, days, due) => {
    expect(
      packageStillDue({
        status: 'active',
        expiresOn: on(days),
        vnToday,
        daysBefore,
        currentMark: daysBefore,
      }),
    ).toBe(due);
  });

  it.each([
    ['the campaign now reminds at 1 day', 7, 1],
    ['the campaign now reminds at 7 days', 1, 7],
    ['the campaign has no package trigger any more', 7, null],
  ] as const)('is not due when %s', (_name, daysBefore, currentMark) => {
    const source = parsePackageSourceKey(
      `package:0190f3b2-1111-7abc-8def-000000000001:${daysBefore}`,
    )!;
    expect(
      packageStillDue({
        status: 'active',
        expiresOn: on(1),
        vnToday,
        daysBefore: source.daysBefore,
        currentMark,
      }),
    ).toBe(false);
  });

  it('is not due without a last day', () => {
    expect(
      packageStillDue({
        status: 'active',
        expiresOn: null,
        vnToday,
        daysBefore: 7,
        currentMark: 7,
      }),
    ).toBe(false);
  });

  it.each(['completed', 'cancelled', 'expired'])('is not due for a %s package', (status) => {
    expect(
      packageStillDue({ status, expiresOn: on(1), vnToday, daysBefore: 7, currentMark: 7 }),
    ).toBe(false);
  });
});

describe('wasRunningAt', () => {
  it.each([
    [[], false],
    [[{ toStatus: 'running' as CampaignStatus, at: E - 10 }], true],
    [[{ toStatus: 'running' as CampaignStatus, at: E }], false],
    [
      [
        { toStatus: 'running' as CampaignStatus, at: E - 10 },
        { toStatus: 'paused' as CampaignStatus, at: E - 5 },
      ],
      false,
    ],
    [
      [
        { toStatus: 'running' as CampaignStatus, at: E - 10 },
        { toStatus: 'paused' as CampaignStatus, at: E - 5 },
        { toStatus: 'running' as CampaignStatus, at: E - 1 },
      ],
      true,
    ],
    [
      [
        { toStatus: 'running' as CampaignStatus, at: E - 10 },
        { toStatus: 'paused' as CampaignStatus, at: E - 5 },
        { toStatus: 'running' as CampaignStatus, at: E + 1 },
      ],
      false,
    ],
    [[{ toStatus: 'scheduled' as CampaignStatus, at: E - 5 }], false],
    [
      [
        { toStatus: 'running' as CampaignStatus, at: E - 5 },
        { toStatus: 'paused' as CampaignStatus, at: E - 5 },
      ],
      false,
    ],
  ] as const)('at E, returns %s for the supplied history', (history, expected) => {
    expect(wasRunningAt(history, E)).toBe(expected);
  });

  it('does not depend on input order', () => {
    expect(
      wasRunningAt(
        [
          { toStatus: 'running', at: E - 1 },
          { toStatus: 'paused', at: E - 5 },
          { toStatus: 'running', at: E - 10 },
        ],
        E,
      ),
    ).toBe(true);
  });
});

describe('appointmentSourceMatches', () => {
  const appointment = {
    status: 'completed',
    branchId: 'A',
    serviceId: 's1',
    completedAt: E,
  };

  it.each([
    [appointment, { branchId: 'A', serviceIds: ['s1'] }, true],
    [appointment, { branchId: 'A', serviceIds: null }, true],
    [appointment, { branchId: 'A', serviceIds: ['s2'] }, false],
    [appointment, { branchId: 'A', serviceIds: [] }, false],
    [appointment, { branchId: 'B', serviceIds: ['s1'] }, false],
    [{ ...appointment, status: 'confirmed' }, { branchId: 'A', serviceIds: ['s1'] }, false],
    [{ ...appointment, completedAt: null }, { branchId: 'A', serviceIds: ['s1'] }, false],
  ] as const)(
    'returns %s for the appointment and campaign source',
    (actual, campaign, expected) => {
      expect(appointmentSourceMatches(actual, campaign)).toBe(expected);
    },
  );
});

describe('planEnrollment', () => {
  const base = {
    now: E,
    dueAt: E + HOUR_MS,
    endsAt: E + 30 * DAY_MS,
    campaignId: 'c1',
    campaignStatus: 'running' as CampaignStatus,
    sourceKey: 'customer',
    survivorCustomerId: 'new',
    chainCustomerIds: ['new', 'old'] as const,
    existing: [] as readonly { campaignId: string; customerId: string; sourceKey: string }[],
  };

  it('enrols a new customer at the due time', () => {
    expect(planEnrollment(base)).toEqual({
      enroll: true,
      customerId: 'new',
      sourceKey: 'customer',
      dueAt: E + HOUR_MS,
    });
  });

  it.each([
    ['scheduled', 'not_running'],
    ['paused', 'not_running'],
  ] as const)('%s is not eligible to enrol', (campaignStatus, reason) => {
    expect(planEnrollment({ ...base, campaignStatus })).toEqual({ enroll: false, reason });
  });

  it.each([
    [{ now: base.endsAt }, 'campaign_ended'],
    [{ dueAt: base.endsAt }, 'ends_before_due'],
    [{ dueAt: base.endsAt - 1 }, 'enroll'],
    [{ now: base.dueAt + DAY_MS }, 'enroll'],
    [{ now: base.dueAt + DAY_MS + 1 }, 'too_late'],
  ] as const)('applies the due and end boundary %s', (overrides, result) => {
    const decision = planEnrollment({ ...base, ...overrides });
    if (result === 'enroll') {
      expect(decision.enroll).toBe(true);
    } else {
      expect(decision).toEqual({ enroll: false, reason: result });
    }
  });

  it.each([
    [{ campaignId: 'c1', customerId: 'new', sourceKey: 'customer' }, 'already_enrolled'],
    [{ campaignId: 'c1', customerId: 'old', sourceKey: 'customer' }, 'already_enrolled'],
    [{ campaignId: 'c1', customerId: 'new', sourceKey: 'birthday:2026' }, 'enroll'],
    [{ campaignId: 'c1', customerId: 'other', sourceKey: 'customer' }, 'enroll'],
    [{ campaignId: 'c2', customerId: 'new', sourceKey: 'customer' }, 'enroll'],
  ] as const)('checks existing enrolments %s', (row, result) => {
    const decision = planEnrollment({ ...base, existing: [row] });
    if (result === 'enroll') {
      expect(decision.enroll).toBe(true);
    } else {
      expect(decision).toEqual({ enroll: false, reason: result });
    }
  });

  it('finds an existing enrolment through a chain with only the old profile', () => {
    expect(
      planEnrollment({
        ...base,
        chainCustomerIds: ['old'],
        existing: [{ campaignId: 'c1', customerId: 'new', sourceKey: 'customer' }],
      }),
    ).toEqual({ enroll: false, reason: 'already_enrolled' });
  });

  it.each(['now', 'dueAt', 'endsAt'] as const)('rejects non-finite %s', (field) => {
    expect(() => planEnrollment({ ...base, [field]: Number.NaN })).toThrow(RangeError);
  });

  it('does not treat another birthday year as already enrolled', () => {
    expect(
      planEnrollment({
        ...base,
        sourceKey: 'birthday:2026',
        existing: [{ campaignId: 'c1', customerId: 'old', sourceKey: 'birthday:2025' }],
      }),
    ).toEqual({
      enroll: true,
      customerId: 'new',
      sourceKey: 'birthday:2026',
      dueAt: E + HOUR_MS,
    });
  });
});

describe('decideEnrollmentStop', () => {
  const base = {
    now: E + DAY_MS,
    dueAt: E + 7 * DAY_MS,
    campaignStatus: 'running' as CampaignStatus,
    endsAt: E + 30 * DAY_MS,
    enrollment: {
      id: 'e2',
      createdAt: E,
      sourceKey: 'customer',
      triggerType: 'segment_entry' as const,
    },
    chainEnrollments: [{ id: 'e2', createdAt: E, sourceKey: 'customer' }],
    optedOut: false,
    lastSentAt: null,
    inboundAts: [] as number[],
    campaignLinkBookingAts: [] as number[],
    sourceAppointmentStatus: null,
    newAppointmentAts: [] as number[],
    matchesFilter: null as boolean | null,
  };

  it('keeps a pending enrollment running', () => {
    expect(decideEnrollmentStop(base)).toBeNull();
  });

  const packageReminder = {
    ...base,
    enrollment: { ...base.enrollment, triggerType: 'package_expiring' as const },
  };

  it.each([false, null, undefined])(
    'stops a package reminder when the package is not due (%s)',
    (packageDue) => {
      expect(decideEnrollmentStop({ ...packageReminder, packageDue })).toBe('package_changed');
    },
  );

  it('keeps a package reminder while the package is due', () => {
    expect(decideEnrollmentStop({ ...packageReminder, packageDue: true })).toBeNull();
  });

  it('prioritizes opt-out over a changed package', () => {
    expect(decideEnrollmentStop({ ...packageReminder, packageDue: false, optedOut: true })).toBe(
      'opted_out',
    );
  });

  it('stops for opt-out even when the pending step is in the future', () => {
    expect(decideEnrollmentStop({ ...base, optedOut: true })).toBe('opted_out');
  });

  it('prioritizes cancellation over opt-out', () => {
    expect(decideEnrollmentStop({ ...base, campaignStatus: 'cancelled', optedOut: true })).toBe(
      'campaign_cancelled',
    );
  });

  it('stops completed campaigns at their end boundary', () => {
    expect(decideEnrollmentStop({ ...base, campaignStatus: 'completed', now: base.endsAt })).toBe(
      'campaign_ended',
    );
    expect(decideEnrollmentStop({ ...base, now: base.endsAt })).toBe('campaign_ended');
  });

  it('does not stop paused campaigns', () => {
    expect(decideEnrollmentStop({ ...base, campaignStatus: 'paused' })).toBeNull();
  });

  it.each([
    [E + 99, null],
    [E + 100, 'replied'],
  ] as const)(
    'uses an inclusive reply boundary at the last sent time: inbound %s',
    (inboundAt, expected) => {
      expect(decideEnrollmentStop({ ...base, lastSentAt: E + 100, inboundAts: [inboundAt] })).toBe(
        expected,
      );
    },
  );

  it('ignores inbound messages when no step has been sent', () => {
    expect(decideEnrollmentStop({ ...base, inboundAts: [E + 100] })).toBeNull();
  });

  it.each([
    [E - 1, null],
    [E, 'booked'],
  ] as const)(
    'uses an inclusive campaign-link booking boundary: booking %s',
    (bookingAt, expected) => {
      expect(decideEnrollmentStop({ ...base, campaignLinkBookingAts: [bookingAt] })).toBe(expected);
    },
  );

  it.each([
    [{ matchesFilter: false, dueAt: base.now }, 'left_segment'],
    [{ matchesFilter: false, dueAt: base.now + 1 }, null],
    [{ matchesFilter: false, dueAt: null }, null],
    [{ matchesFilter: true, dueAt: base.now }, null],
  ] as const)('applies the filter stop boundary %s', (overrides, expected) => {
    expect(decideEnrollmentStop({ ...base, ...overrides })).toBe(expected);
  });

  it.each([
    [{ id: 'e1', createdAt: E - 1, sourceKey: 'customer' }, 'merged'],
    [{ id: 'e3', createdAt: E + 1, sourceKey: 'customer' }, null],
    [{ id: 'e1', createdAt: E, sourceKey: 'customer' }, 'merged'],
    [{ id: 'e3', createdAt: E, sourceKey: 'customer' }, null],
    [{ id: 'e1', createdAt: E - 1, sourceKey: 'birthday:2026' }, null],
  ] as const)(
    'applies the merge survivor ordering: chain member %s',
    (chainEnrollment, expected) => {
      expect(
        decideEnrollmentStop({
          ...base,
          chainEnrollments: [base.chainEnrollments[0]!, chainEnrollment],
        }),
      ).toBe(expected);
    },
  );

  it.each([
    ['completed', null],
    ['in_progress', 'appointment_reverted'],
    [null, 'appointment_reverted'],
  ] as const)(
    'stops an appointment enrollment when source status is %s',
    (sourceAppointmentStatus, expected) => {
      expect(
        decideEnrollmentStop({
          ...base,
          enrollment: { ...base.enrollment, triggerType: 'appointment_completed' },
          sourceAppointmentStatus,
        }),
      ).toBe(expected);
    },
  );

  it('does not apply appointment reversion to other triggers', () => {
    expect(decideEnrollmentStop({ ...base, sourceAppointmentStatus: null })).toBeNull();
  });

  it.each([
    [E - 1, null],
    [E, 'rebooked'],
  ] as const)('stops reactivation after a new appointment at %s', (appointmentAt, expected) => {
    expect(
      decideEnrollmentStop({
        ...base,
        enrollment: { ...base.enrollment, triggerType: 'reactivation' },
        newAppointmentAts: [appointmentAt],
      }),
    ).toBe(expected);
  });

  it('does not rebook other triggers', () => {
    expect(decideEnrollmentStop({ ...base, newAppointmentAts: [E] })).toBeNull();
  });

  it('uses the first applicable reason', () => {
    expect(
      decideEnrollmentStop({
        ...base,
        optedOut: true,
        lastSentAt: E,
        inboundAts: [E],
        campaignLinkBookingAts: [E],
      }),
    ).toBe('opted_out');
    expect(
      decideEnrollmentStop({
        ...base,
        lastSentAt: E,
        inboundAts: [E],
        campaignLinkBookingAts: [E],
      }),
    ).toBe('replied');
  });

  it.each(['now', 'endsAt'] as const)('rejects non-finite %s', (field) => {
    expect(() => decideEnrollmentStop({ ...base, [field]: Number.NaN })).toThrow(RangeError);
  });
});
