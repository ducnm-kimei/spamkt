// Fake responses for the appointment materials screenshot (S8-17b2); screenshots only, never
// imported by product runtime code. Read-only: every write is refused. Reuses the appointments
// fixture for the calendar and serves the in-service appointment's detail plus its consume-only
// inventory reads. No stock amounts, costs or customer contact details.
import {
  APPOINTMENTS_FIXTURE_DATE,
  APPOINTMENTS_FIXTURE_PATTERNS,
  appointmentsFixture,
} from './ui-shots-appointments-fixtures.mjs';

/** The in-progress appointment of the appointments fixture day. */
export const CONSUMPTION_FIXTURE_APPOINTMENT_ID = '0199f000-0000-7000-8000-00000000a506';
export const CONSUMPTION_FIXTURE_PATTERNS = [
  ...APPOINTMENTS_FIXTURE_PATTERNS,
  '**/api/inventory/appointments/**',
];
export const MY_DAY_CONSUMPTION_FIXTURE_PATTERNS = [
  ...CONSUMPTION_FIXTURE_PATTERNS,
  '**/api/me',
  '**/api/me/today',
  '**/api/me/schedule**',
];

/** Dedicated consume-only actor and own-schedule provenance; never used by the detail fixture.
 * @param {string} path @param {string} method
 */
export function myDayConsumptionFixture(path, method) {
  if (method !== 'GET') return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
  const url = new URL(path, 'http://ui-shots.local');
  const appointment = dayAppointment();
  if (url.pathname === '/api/me') {
    const assigned = { all: false, branchIds: [], assigned: true, own: false };
    return {
      status: 200,
      body: {
        user: {
          id: appointment.performerUserId,
          fullName: 'KTV mẫu',
          email: null,
          phoneMasked: null,
        },
        isOwner: false,
        memberships: [],
        branches: [{ id: appointment.branchId, name: 'Cơ sở mẫu' }],
        permissions: {
          'appointment.view': assigned,
          'shift.view': assigned,
          'inventory.consume': assigned,
        },
      },
    };
  }
  if (url.pathname === '/api/me/schedule') return { status: 200, body: { days: [], timeOff: [] } };
  if (url.pathname === '/api/me/today')
    return {
      status: 200,
      body: {
        date: APPOINTMENTS_FIXTURE_DATE,
        offToday: null,
        timeOff: [],
        shifts: [
          {
            branchId: appointment.branchId,
            workDate: APPOINTMENTS_FIXTURE_DATE,
            startsAt: appointment.startsAt,
            endsAt: appointment.endsAt,
          },
        ],
        appointments: [
          {
            id: appointment.id,
            branchId: appointment.branchId,
            startsAt: appointment.startsAt,
            endsAt: appointment.endsAt,
            status: appointment.status,
            version: appointment.version,
            serviceName: appointment.serviceName,
            resourceId: appointment.resourceId,
            resourceName: appointment.resourceName ?? null,
            customer: { id: null, name: 'Khách mẫu' },
            contactPhoneE164: null,
            performerAckAt: null,
          },
        ],
      },
    };
  if (
    url.pathname ===
    `/api/inventory/appointments/${CONSUMPTION_FIXTURE_APPOINTMENT_ID}/consumption-options`
  ) {
    return { status: 200, body: { ...options(appointment), restrictedToNorm: true } };
  }
  return appointmentConsumptionFixture(path, method);
}

/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;
const warehouseId = id('a581');

function dayAppointment() {
  const from = new Date(`${APPOINTMENTS_FIXTURE_DATE}T00:00:00.000+07:00`);
  const to = new Date(from.valueOf() + 24 * 60 * 60_000);
  const day = appointmentsFixture(
    `/api/appointments?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`,
    'GET',
  );
  if (!day?.body) throw new Error('fixture appointment day missing');
  const items = /** @type {{items: Array<Record<string, unknown>>}} */ (day.body).items;
  const found = items.find((item) => item.id === CONSUMPTION_FIXTURE_APPOINTMENT_ID);
  if (!found) throw new Error('fixture appointment missing');
  return found;
}

const norm = [
  {
    productId: id('a541'),
    productCode: 'SR-MAU',
    productName: 'Serum dưỡng mẫu',
    baseUnit: 'ml',
    productStatus: 'active',
    quantity: '2.5',
    units: ['ml'],
  },
  {
    productId: id('a542'),
    productCode: 'MN-MAU',
    productName: 'Mặt nạ giấy mẫu',
    baseUnit: 'miếng',
    productStatus: 'active',
    quantity: '1',
    units: ['miếng'],
  },
];

/** @param {Record<string, unknown>} appointment */
const options = (appointment) => {
  const first = norm[0];
  if (!first) throw new Error('fixture norm line missing');
  return optionsWith(appointment, first.productId);
};

/**
 * @param {Record<string, unknown>} appointment
 * @param {string} firstProductId
 */
const optionsWith = (appointment, firstProductId) => ({
  appointmentId: CONSUMPTION_FIXTURE_APPOINTMENT_ID,
  branchId: appointment.branchId,
  serviceId: appointment.serviceId,
  status: 'in_progress',
  restrictedToNorm: false,
  norm,
  warehouses: [{ id: warehouseId, name: 'Kho cơ sở mẫu', isDefault: true }],
  lots: [
    {
      warehouseId,
      productId: firstProductId,
      lotCode: 'LO-MAU-01',
      expiryDate: '2027-06-30',
    },
  ],
});

/** @param {string} path @param {string} method */
export function appointmentConsumptionFixture(path, method) {
  const url = new URL(path, 'http://ui-shots.local');
  const inventory = /^\/api\/inventory\/appointments\/(.+)$/.exec(url.pathname);
  if (!inventory) {
    if (url.pathname === `/api/appointments/${CONSUMPTION_FIXTURE_APPOINTMENT_ID}`) {
      if (method !== 'GET') return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
      return {
        status: 200,
        body: {
          ...dayAppointment(),
          allowedActions: ['complete'],
          history: [],
          reminders: [],
        },
      };
    }
    return appointmentsFixture(path, method);
  }
  if (method !== 'GET') return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
  const rest = inventory[1];
  if (rest === 'availability') return { status: 200, body: { enabled: true } };
  if (rest === `${CONSUMPTION_FIXTURE_APPOINTMENT_ID}/deduction`)
    return {
      status: 200,
      body: { appointmentId: CONSUMPTION_FIXTURE_APPOINTMENT_ID, status: 'none' },
    };
  if (rest === `${CONSUMPTION_FIXTURE_APPOINTMENT_ID}/consumption-options`) {
    const body = options(dayAppointment());
    if (url.searchParams.get('includeExtra') !== 'true') return { status: 200, body };
    return {
      status: 200,
      body: {
        ...body,
        extraMaterials: {
          items: [
            { productId: id('a543'), code: 'GT-MAU', name: 'Gạc tẩy mẫu', baseUnit: 'miếng' },
          ],
          nextCursor: null,
        },
      },
    };
  }
  return { status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } };
}
