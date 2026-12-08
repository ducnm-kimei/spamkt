import {
  BOOKING_SETUP_GAP_CODES,
  findBookingSetupGaps,
  type BookingSetupInput,
} from './booking-setup.ts';
import {
  explainNoSlots,
  localDateTimeToUtcMs,
  type AvailabilityInput,
  type NoSlotReason,
} from './index.ts';
import { describe, expect, it } from 'vitest';

const service = (id: string, over: Partial<BookingSetupInput['services'][number]> = {}) => ({
  id,
  name: `Service ${id}`,
  requiresDoctor: false,
  resourceKind: null,
  ...over,
});

const performer = (
  serviceIds: string[],
  over: Partial<BookingSetupInput['performers'][number]> = {},
) => ({
  isDoctor: false,
  serviceIds,
  hasShift: false,
  ...over,
});

const input = (over: Partial<BookingSetupInput> = {}): BookingSetupInput => ({
  hasOpeningHours: true,
  useShifts: false,
  services: [service('s1')],
  resourceKinds: [],
  performers: [performer(['s1'])],
  ...over,
});

describe('findBookingSetupGaps', () => {
  it.each([
    [
      'complete setup',
      input({ useShifts: true, performers: [performer(['s1'], { hasShift: true })] }),
      [],
    ],
    [
      'no hours and no services',
      input({ hasOpeningHours: false, services: [], performers: [] }),
      [
        { code: 'no_opening_hours', resourceKind: null, services: [] },
        { code: 'no_service', resourceKind: null, services: [] },
      ],
    ],
    [
      'missing bed',
      input({ services: [service('s1', { resourceKind: 'bed' })] }),
      [{ code: 'no_resource', resourceKind: 'bed', services: [{ id: 's1', name: 'Service s1' }] }],
    ],
    [
      'groups resources by kind',
      input({
        services: [
          service('s1', { resourceKind: 'bed' }),
          service('s2', { resourceKind: 'bed' }),
          service('s3', { resourceKind: 'machine' }),
        ],
        performers: [performer(['s1', 's2', 's3'])],
      }),
      [
        {
          code: 'no_resource',
          resourceKind: 'bed',
          services: [
            { id: 's1', name: 'Service s1' },
            { id: 's2', name: 'Service s2' },
          ],
        },
        {
          code: 'no_resource',
          resourceKind: 'machine',
          services: [{ id: 's3', name: 'Service s3' }],
        },
      ],
    ],
    [
      'doctor required but only a non-doctor has skill',
      input({
        services: [service('s1', { requiresDoctor: true })],
      }),
      [{ code: 'no_doctor', resourceKind: null, services: [{ id: 's1', name: 'Service s1' }] }],
    ],
    [
      'doctor required without a skilled doctor',
      input({
        services: [service('s1', { requiresDoctor: true })],
        performers: [performer(['s2'], { isDoctor: true })],
      }),
      [{ code: 'no_doctor', resourceKind: null, services: [{ id: 's1', name: 'Service s1' }] }],
    ],
    [
      'no skilled performer does not become no shift',
      input({
        useShifts: true,
        performers: [performer([], { hasShift: true })],
      }),
      [{ code: 'no_performer', resourceKind: null, services: [{ id: 's1', name: 'Service s1' }] }],
    ],
    [
      'eligible performer without a shift',
      input({
        useShifts: true,
        performers: [performer(['s1']), performer([], { hasShift: true })],
      }),
      [{ code: 'no_shift', resourceKind: null, services: [{ id: 's1', name: 'Service s1' }] }],
    ],
    ['shifts disabled', input({ performers: [performer(['s1'])] }), []],
  ])('%s', (_name, value, expected) => {
    expect(findBookingSetupGaps(value)).toEqual(expected);
  });

  it('keeps the declared code order and input service order', () => {
    const value = input({
      hasOpeningHours: false,
      useShifts: true,
      services: [
        service('s1', { resourceKind: 'machine' }),
        service('s2', { resourceKind: 'bed' }),
      ],
      performers: [],
    });
    expect(findBookingSetupGaps(value).map(({ code }) => code)).toEqual([
      'no_opening_hours',
      'no_resource',
      'no_resource',
      'no_performer',
    ]);
    expect(BOOKING_SETUP_GAP_CODES).toEqual([
      'no_opening_hours',
      'no_service',
      'no_resource',
      'no_doctor',
      'no_performer',
      'no_shift',
    ]);
  });
});

const availabilityBase = (over: Partial<AvailabilityInput> = {}): AvailabilityInput => ({
  date: '2030-02-01',
  now: localDateTimeToUtcMs('2030-01-31', 12 * 60, 'Asia/Ho_Chi_Minh'),
  openingHours: [{ weekday: 5, opensAt: '08:00', closesAt: '20:00' }],
  closureDates: [],
  minLeadMinutes: 0,
  maxAdvanceDays: 14,
  slotStepMinutes: 15,
  service: { durationMinutes: 30, cleanupMinutes: 0, requiresDoctor: false, resourceKind: null },
  resources: [{ id: 'resource', kind: 'room', capacity: 1 }],
  performers: [{ userId: 'performer', isDoctor: false }],
  appointments: [],
  holds: [],
  ...over,
});

describe('booking setup reason alignment', () => {
  it.each([
    ['no_opening_hours', { openingHours: [] }, 'no_opening_hours'],
    [
      'no_resource',
      { service: { ...availabilityBase().service, resourceKind: 'bed' }, resources: [] },
      'no_resource',
    ],
    ['no_performer', { performers: [] }, 'no_performer'],
    [
      'no_doctor',
      {
        service: { ...availabilityBase().service, requiresDoctor: true },
        performers: [{ userId: 'performer', isDoctor: false }],
      },
      'no_doctor',
    ],
    ['no_shift', { useShifts: true, branchId: 'branch', shifts: [], timeOff: [] }, 'no_shift'],
  ] as const)('%s', (_name, over, expected: NoSlotReason) => {
    expect(explainNoSlots(availabilityBase(over))).toBe(expected);
  });
});
