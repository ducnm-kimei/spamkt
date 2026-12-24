// Fake responses for the walk-in dialog screenshots (S30-03d); screenshots only, never imported by
// product runtime code. Read-only: every write is refused. Composes the customers and appointments
// fixtures and adds what the dialog reads on top: a manager's /api/me, the services of the sample
// packages and who is free now. No customer contact details.
import {
  APPOINTMENTS_FIXTURE_PATTERNS,
  appointmentsFixture,
} from './ui-shots-appointments-fixtures.mjs';
import { CUSTOMER_FIXTURE_PATTERNS, customersFixture } from './ui-shots-customers-fixtures.mjs';

export const WALK_IN_FIXTURE_PATTERNS = [
  ...CUSTOMER_FIXTURE_PATTERNS,
  ...APPOINTMENTS_FIXTURE_PATTERNS,
  '**/api/me',
];

/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;

const all = { all: true, branchIds: [], assigned: false, own: false };
const me = {
  user: { id: id('e602'), fullName: 'Quản lý mẫu', email: null, phoneMasked: null },
  isOwner: false,
  memberships: [],
  // The branch of the customers fixture, so its branch-bound packages are usable here.
  branches: [{ id: id('e901'), name: 'Cơ sở mẫu' }],
  permissions: {
    'customer.view': all,
    'customer.package': all,
    'appointment.view': all,
    'appointment.create': all,
    'appointment.approve': all,
    'booking.settings': all,
  },
};

/** The services of the packages in the customers fixture. */
const packageServices = [
  { id: id('ed02'), name: 'Điều trị nám' },
  { id: id('ed03'), name: 'Triệt lông nách' },
  { id: id('ed04'), name: 'Triệt lông chân' },
];

/** @param {{ items: Array<{ service: object }> }} body */
function withPackageServices({ items }) {
  const first = items[0];
  if (!first) throw new Error('fixture service missing');
  const added = packageServices.map((service) => ({
    ...first,
    enabled: true,
    service: { ...first.service, ...service, resourceKind: 'room' },
  }));
  return { items: [...items, ...added] };
}

/** @param {{ performers: Array<{ userId: string, name: string }> }} body @param {string | null} date */
const withNow = (body, date) => ({
  ...body,
  now: {
    startsAt: `${date}T10:00:00+07:00`,
    refusal: null,
    performers: body.performers.map((performer, index) => ({
      ...performer,
      free: index === 0,
      overlappable: index === 1,
    })),
    freeResourceIds: [id('a571')],
  },
});

/** @param {string} path @param {string} method @returns {{ status: number, body: unknown }} */
export function walkInFixture(path, method) {
  if (method !== 'GET') return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
  const { pathname, searchParams } = new URL(path, 'http://ui-shots.local');
  if (pathname === '/api/me') return { status: 200, body: me };
  const result = appointmentsFixture(path, method) ?? customersFixture(path, method);
  if (result.status !== 200) return result;
  if (/^\/api\/branches\/[^/]+\/services$/.test(pathname)) {
    const body = /** @type {Parameters<typeof withPackageServices>[0]} */ (result.body);
    return { status: 200, body: withPackageServices(body) };
  }
  if (pathname === '/api/appointments/availability' && searchParams.get('includeNow') === 'true') {
    const body = /** @type {Parameters<typeof withNow>[0]} */ (result.body);
    return { status: 200, body: withNow(body, searchParams.get('date')) };
  }
  return result;
}
