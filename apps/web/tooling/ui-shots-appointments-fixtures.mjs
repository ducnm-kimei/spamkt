// Fake Appointments responses for screenshots only; never imported by product runtime code.
export const APPOINTMENTS_FIXTURE_DATE = '2026-11-03';
export const APPOINTMENT_FIXTURE_ID = '0199f000-0000-7000-8000-00000000a501';
export const APPOINTMENTS_FIXTURE_PATTERNS = [
  '**/api/appointments**',
  '**/api/branches/*/services',
  '**/api/branches/*/resources',
];

/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;
export const APPOINTMENT_CONFIRMED_FIXTURE_ID = id('a504');
const branchId = id('a599');
const serviceIds = [id('a551'), id('a552')];
export const FIXTURE_PERFORMERS = {
  lan: { id: id('a591'), name: 'Kỹ thuật viên Lan mẫu' },
  minh: { id: id('a592'), name: 'Bác sỹ Minh mẫu' },
};
const customers = [
  'Khách Mây mẫu',
  'Khách Nắng mẫu',
  'Khách Gió mẫu',
  'Khách Sương mẫu',
  'Khách Tuyết mẫu',
];

/**
 * @param {{number: number, date: string, hour: number, minute?: number, duration?: number, status: string, performer: 'lan' | 'minh' | null, customer: number, service: number, customerNotNotified?: boolean, customerNote?: string | null, internalNote?: string | null}} input
 */
function appointment(input) {
  const minute = input.minute ?? 0;
  const duration = input.duration ?? 45;
  const startsAt = new Date(
    `${input.date}T${String(input.hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000+07:00`,
  );
  const endsAt = new Date(startsAt.valueOf() + duration * 60_000);
  const blockedUntil = new Date(endsAt.valueOf() + 15 * 60_000);
  const performer = input.performer ? FIXTURE_PERFORMERS[input.performer] : null;
  return {
    id: id(`a5${String(input.number).padStart(2, '0')}`),
    branchId,
    serviceId: serviceIds[input.service % serviceIds.length],
    serviceName: input.service === 1 ? 'Tư vấn da chuyên sâu' : 'Chăm sóc da cơ bản',
    status: input.status,
    version: 1,
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString(),
    blockedUntil: blockedUntil.toISOString(),
    customer: {
      id: id(`a5${String(61 + input.customer).padStart(2, '0')}`),
      name: customers[input.customer],
    },
    contactName: null,
    contactPhoneE164: null,
    source: 'staff',
    customerNotNotified: input.customerNotNotified ?? false,
    customerNote: input.customerNote ?? null,
    internalNote: input.internalNote ?? null,
    performerName: performer?.name ?? null,
    performerUserId: performer?.id ?? null,
    resourceId: null,
  };
}

/**
 * @param {number} number @param {number} hour @param {string} status
 * @param {'lan' | 'minh' | null} performer @param {number} customer @param {number} service
 * @param {{minute?: number, customerNotNotified?: boolean, customerNote?: string, internalNote?: string}} [extra]
 */
const day = (number, hour, status, performer, customer, service, extra = {}) =>
  appointment({
    number,
    date: APPOINTMENTS_FIXTURE_DATE,
    hour,
    status,
    performer,
    customer,
    service,
    ...extra,
  });

const dayAppointments = [
  day(1, 8, 'pending', 'lan', 0, 0, { internalNote: 'Khách ưu tiên mẫu.' }),
  day(2, 16, 'pending', null, 1, 1, {
    customerNotNotified: true,
    customerNote: 'Khách muốn được tư vấn.',
  }),
  day(3, 8, 'proposed', 'minh', 2, 1, { minute: 15 }),
  day(4, 10, 'confirmed', 'lan', 3, 0),
  day(5, 11, 'checked_in', 'minh', 4, 1),
  day(6, 12, 'in_progress', 'lan', 0, 0),
  day(7, 13, 'completed', 'minh', 1, 1),
  day(8, 14, 'cancelled', null, 2, 0),
  day(9, 15, 'no_show', 'lan', 3, 0),
];

/** @param {number} number @param {string} date @param {number} hour @param {'lan' | 'minh'} performer @param {number} customer @param {number} service */
const extraConfirmed = (number, date, hour, performer, customer, service) =>
  appointment({ number, date, hour, status: 'confirmed', performer, customer, service });
const extraAppointments = [
  extraConfirmed(10, '2026-11-04', 9, 'minh', 4, 1),
  extraConfirmed(11, '2026-11-05', 11, 'lan', 2, 0),
  extraConfirmed(12, '2026-11-06', 14, 'minh', 0, 1),
];

const allAppointments = [...dayAppointments, ...extraAppointments];
const pendingAppointment = dayAppointments[0];
const confirmedAppointment = dayAppointments.find(
  (item) => item.id === APPOINTMENT_CONFIRMED_FIXTURE_ID,
);
if (!confirmedAppointment) throw new Error('UI_SHOTS_CONFIRMED_APPOINTMENT_NOT_FOUND');
const history = [
  {
    actorKind: 'system',
    actorUserId: null,
    createdAt: '2026-11-02T12:00:00.000Z',
    fromStatus: null,
    toStatus: 'pending',
    reasonCode: null,
  },
  {
    actorKind: 'system',
    actorUserId: null,
    createdAt: '2026-11-02T12:05:00.000Z',
    fromStatus: 'pending',
    toStatus: 'pending',
    reasonCode: null,
  },
];
const confirmedHistory = [
  {
    actorKind: 'system',
    actorUserId: null,
    createdAt: '2026-11-02T12:00:00.000Z',
    fromStatus: null,
    toStatus: 'pending',
    reasonCode: null,
  },
  {
    actorKind: 'system',
    actorUserId: null,
    createdAt: '2026-11-02T12:05:00.000Z',
    fromStatus: 'pending',
    toStatus: 'confirmed',
    reasonCode: null,
  },
];

const services = [
  {
    cleanupMinutes: 15,
    durationMinutes: null,
    effectiveCleanupMinutes: 15,
    effectiveDurationMinutes: 60,
    enabled: true,
    service: {
      id: serviceIds[0],
      name: 'Chăm sóc da cơ bản',
      description: null,
      category: 'Chăm sóc da',
      durationMinutes: 60,
      cleanupMinutes: 15,
      requiresDoctor: false,
      resourceKind: 'room',
      priceVnd: 350000,
      sortOrder: 1,
      status: 'active',
      updatedAt: '2026-10-01T00:00:00.000Z',
      version: 1,
    },
  },
  {
    cleanupMinutes: 10,
    durationMinutes: null,
    effectiveCleanupMinutes: 10,
    effectiveDurationMinutes: 45,
    enabled: true,
    service: {
      id: serviceIds[1],
      name: 'Tư vấn da chuyên sâu',
      description: null,
      category: 'Tư vấn',
      durationMinutes: 45,
      cleanupMinutes: 10,
      requiresDoctor: true,
      resourceKind: 'room',
      priceVnd: null,
      sortOrder: 2,
      status: 'active',
      updatedAt: '2026-10-01T00:00:00.000Z',
      version: 1,
    },
  },
];

const resources = [
  {
    branchId,
    capacity: 1,
    id: id('a571'),
    kind: 'room',
    name: 'Phòng Hoa mẫu',
    status: 'active',
    version: 1,
  },
  {
    branchId,
    capacity: 1,
    id: id('a572'),
    kind: 'room',
    name: 'Phòng Sen mẫu',
    status: 'active',
    version: 1,
  },
];

/** @param {string} date */
function availability(date) {
  const performers = Object.values(FIXTURE_PERFORMERS).map(({ id: userId, name }) => ({
    userId,
    name,
  }));
  /** @type {Array<[string, boolean]>} */
  const times = [
    ['09:00', true],
    ['09:15', false],
    ['10:00', true],
    ['10:15', true],
  ];
  const slots = times.map(([time, free]) => {
    const startsAt = `${date}T${time}:00+07:00`;
    const endsAt = new Date(Date.parse(startsAt) + 60 * 60_000).toISOString();
    return {
      startsAt,
      endsAt,
      free,
      performers: performers.map((performer) => ({ ...performer, free })),
    };
  });
  return {
    slots,
    reason: null,
    performers,
    overlapOverrideAllowed: true,
    startMode: 'exact',
    exactStartAllowed: true,
    slotStepMinutes: 15,
  };
}

/** @param {string} path @param {string} method */
export function appointmentsFixture(path, method) {
  const url = new URL(path, 'http://ui-shots.local');
  const isAppointmentPath = /^\/api\/appointments(?:\/.*)?$/.test(url.pathname);
  const branchMatch = /^\/api\/branches\/[^/]+\/(services|resources)$/.exec(url.pathname);
  if (!isAppointmentPath && !branchMatch) return null;
  if (method !== 'GET') return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };

  if (branchMatch?.[1] === 'services') return { status: 200, body: { items: services } };
  if (branchMatch?.[1] === 'resources') return { status: 200, body: { items: resources } };
  if (url.pathname === '/api/appointments/pending-count')
    return { status: 200, body: { count: 2 } };
  if (url.pathname === '/api/appointments') {
    if (url.searchParams.get('tab') === 'pending') {
      return {
        status: 200,
        body: {
          items: dayAppointments.filter(({ status }) => status === 'pending'),
          truncated: false,
        },
      };
    }
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    if (!from || !to || !Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to))) {
      return { status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } };
    }
    const lower = Date.parse(from);
    const upper = Date.parse(to);
    const items = allAppointments.filter(({ startsAt }) => {
      const time = Date.parse(startsAt);
      return time >= lower && time < upper;
    });
    return { status: 200, body: { items, truncated: false } };
  }
  if (url.pathname === `/api/appointments/${APPOINTMENT_FIXTURE_ID}`) {
    return {
      status: 200,
      body: {
        ...pendingAppointment,
        allowedActions: ['reject', 'propose', 'confirm', 'cancel', 'edit'],
        history,
      },
    };
  }
  if (url.pathname === `/api/appointments/${APPOINTMENT_CONFIRMED_FIXTURE_ID}`) {
    return {
      status: 200,
      body: {
        ...confirmedAppointment,
        allowedActions: ['edit', 'cancel'],
        history: confirmedHistory,
        reminders: [],
      },
    };
  }
  if (url.pathname === '/api/appointments/availability') {
    const date = url.searchParams.get('date');
    if (date) return { status: 200, body: availability(date) };
    return { status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } };
  }
  return { status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } };
}
