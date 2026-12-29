// Fake overview and report responses for screenshots only; never imported by product runtime code.
import { SCHEDULE_FIXTURE_DATE } from './ui-shots-schedule-fixtures.mjs';

export const OVERVIEW_FIXTURE_DATE = SCHEDULE_FIXTURE_DATE;
export const REPORT_FIXTURE_FROM = '2026-10-28';
export const REPORT_FIXTURE_TO = '2026-11-03';

export const OVERVIEW_FIXTURE_PATTERNS = [
  '**/api/dashboard',
  '**/api/reports/appointments**',
  '**/api/reports/response-times**',
  '**/api/reports/campaigns**',
  '**/api/reports/revenue**',
  '**/api/reports/customer-balance**',
  '**/api/reports/returns-conversions**',
  '**/api/reports/customer-debt**',
  '**/api/appointments**',
];

const STATUSES = [
  'pending',
  'proposed',
  'confirmed',
  'rejected',
  'checked_in',
  'in_progress',
  'completed',
  'cancelled',
  'no_show',
];
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;

/** @param {Record<string, number>} some */
function byStatus(some) {
  return Object.fromEntries(STATUSES.map((s) => [s, some[s] ?? 0]));
}

/** @param {Record<string, number>} status @param {number} customerCount @param {number} worked @param {number} scheduled */
function metrics(status, customerCount, worked, scheduled) {
  const done = (status.completed ?? 0) + (status.no_show ?? 0);
  return {
    byStatus: byStatus(status),
    customerCount,
    workedMinutes: worked,
    scheduledMinutes: scheduled,
    noShowRate: done === 0 ? null : Math.round(((status.no_show ?? 0) / done) * 1000) / 1000,
  };
}

/** @type {Record<string, number>} */
const statusA = {
  pending: 1,
  confirmed: 4,
  checked_in: 1,
  in_progress: 1,
  completed: 9,
  cancelled: 2,
  no_show: 1,
};
/** @type {Record<string, number>} */
const statusB = { pending: 1, proposed: 1, confirmed: 2, rejected: 1, completed: 5, cancelled: 1 };
const sumStatus = Object.fromEntries(
  STATUSES.map((s) => [s, (statusA[s] ?? 0) + (statusB[s] ?? 0)]),
);

const branches = [
  { branchId: id('e001'), branchName: 'Cơ sở Cầu Giấy mẫu' },
  { branchId: id('e002'), branchName: 'Cơ sở Thanh Xuân mẫu' },
];

/** @param {URL} url */
function range(url) {
  const from = url.searchParams.get('from') ?? '';
  const to = url.searchParams.get('to') ?? '';
  return {
    from: DAY.test(from) ? from : REPORT_FIXTURE_FROM,
    to: DAY.test(to) ? to : REPORT_FIXTURE_TO,
  };
}

const dashboard = {
  date: OVERVIEW_FIXTURE_DATE,
  cards: {
    unansweredChats: { awaiting: 5, overdueSla: 2, slaMinutes: 15 },
    appointmentsToday: 8,
    appointmentsPending: 3,
    timeOffPending: 1,
    newCustomers7d: 12,
    zaloAlerts: 1,
    affectedAppointments: { count: 2, capped: false },
    unacknowledged: 4,
    campaignBookings: { bookings: 3, completed: 2 },
    inventory: { lowStock: 3, expiring: 2 },
    revenueToday: 12_500_000,
  },
};

/** @param {{suffix: string, time: string, status: string, customerName: string, serviceName: string, performer: {id: string, name: string} | null}} input */
function overviewAppointment(input) {
  const startsAt = new Date(`${OVERVIEW_FIXTURE_DATE}T${input.time}:00.000+07:00`);
  const endsAt = new Date(startsAt.valueOf() + 45 * 60_000);
  const blockedUntil = new Date(endsAt.valueOf() + 15 * 60_000);
  return {
    id: id(input.suffix),
    branchId: id('e001'),
    serviceId: id(input.serviceName === 'Tư vấn da chuyên sâu' ? 'a552' : 'a551'),
    serviceName: input.serviceName,
    status: input.status,
    version: 1,
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString(),
    blockedUntil: blockedUntil.toISOString(),
    customer: { id: id(`c${input.suffix.slice(1)}`), name: input.customerName },
    contactName: null,
    contactPhoneE164: null,
    source: 'staff',
    customerNotNotified: false,
    customerNote: null,
    internalNote: null,
    performerName: input.performer?.name ?? null,
    performerUserId: input.performer?.id ?? null,
    resourceId: null,
  };
}

const overviewAppointments = [
  overviewAppointment({
    suffix: 'a501',
    time: '09:00',
    status: 'confirmed',
    customerName: 'Khách Mây mẫu',
    serviceName: 'Chăm sóc da cơ bản',
    performer: { id: id('a591'), name: 'Kỹ thuật viên Lan mẫu' },
  }),
  overviewAppointment({
    suffix: 'a502',
    time: '09:30',
    status: 'in_progress',
    customerName: 'Khách Nắng mẫu',
    serviceName: 'Tư vấn da chuyên sâu',
    performer: { id: id('a592'), name: 'Bác sỹ Minh mẫu' },
  }),
  overviewAppointment({
    suffix: 'a503',
    time: '10:00',
    status: 'checked_in',
    customerName: 'Khách Gió mẫu',
    serviceName: 'Chăm sóc da cơ bản',
    performer: { id: id('a591'), name: 'Kỹ thuật viên Lan mẫu' },
  }),
  overviewAppointment({
    suffix: 'a504',
    time: '08:00',
    status: 'pending',
    customerName: 'Khách Sương mẫu',
    serviceName: 'Tư vấn da chuyên sâu',
    performer: null,
  }),
];

const campaignTotalsReport = {
  from: REPORT_FIXTURE_FROM,
  to: REPORT_FIXTURE_TO,
  timeZone: 'Asia/Ho_Chi_Minh',
  campaigns: 4,
  sent: 300,
  unknown: 7,
  replied: 30,
  repliedRate: 0.1,
  bookings: 3,
  bookingsCompleted: 2,
};

/** @param {URL} url */
function appointmentReport(url) {
  return {
    ...range(url),
    timeZone: 'Asia/Ho_Chi_Minh',
    totals: { ...metrics(sumStatus, 17, 1260, 2400), unassignedCount: 1 },
    bySource: { booking_link: 16, staff: 9, customer_app: 0, walk_in: 5 },
    byBranch: [
      { ...branches[0], ...metrics(statusA, 10, 840, 1440) },
      { ...branches[1], ...metrics(statusB, 7, 420, 960) },
    ],
    byPerformer: [
      {
        userId: id('e101'),
        name: 'Kỹ thuật viên Lan mẫu',
        ...metrics({ completed: 7, no_show: 1, confirmed: 2 }, 7, 540, 960),
      },
      {
        userId: id('e102'),
        name: 'Bác sỹ Minh mẫu',
        ...metrics({ completed: 5, confirmed: 1 }, 5, 420, 720),
      },
      {
        userId: id('e103'),
        name: 'Kỹ thuật viên Mai mẫu',
        ...metrics({ pending: 1, confirmed: 1 }, 0, 0, 720),
      },
    ],
  };
}

/** @param {number} conversations @param {number} answered @param {number} within @param {number} overdue @param {number | null} median @param {number | null} p90 */
function response(conversations, answered, within, overdue, median, p90) {
  const counted = answered + overdue;
  return {
    conversations,
    answered,
    answeredWithinSla: within,
    overdueOpen: overdue,
    withinSlaRate: counted === 0 ? null : Math.round((within / counted) * 1000) / 1000,
    medianSeconds: median,
    p90Seconds: p90,
  };
}

/** @param {URL} url */
function responseReport(url) {
  return {
    ...range(url),
    timeZone: 'Asia/Ho_Chi_Minh',
    slaMinutes: 15,
    totals: response(40, 34, 28, 2, 240, 780),
    byChannelAccount: [
      {
        channelAccountId: id('a301'),
        channelAccountName: 'Zalo Q1 mẫu',
        ...response(24, 21, 18, 1, 210, 700),
      },
      {
        channelAccountId: id('a302'),
        channelAccountName: 'Zalo Q3 mẫu',
        ...response(16, 13, 10, 1, 300, 900),
      },
    ],
    byResponder: [
      {
        origin: 'staff',
        userId: id('e101'),
        name: 'Kỹ thuật viên Lan mẫu',
        ...response(18, 17, 15, 0, 180, 600),
      },
      {
        origin: 'staff',
        userId: id('e102'),
        name: 'Bác sỹ Minh mẫu',
        ...response(10, 9, 7, 0, 320, 840),
      },
      { origin: 'other_device', userId: null, name: null, ...response(8, 8, 6, 0, 400, 1000) },
    ],
  };
}

/** @param {URL} url */
function revenueReport(url) {
  return {
    ...range(url),
    timeZone: 'Asia/Ho_Chi_Minh',
    totalVnd: 12_500_000,
    byBranch: [
      { ...branches[0], netVnd: 8_000_000 },
      { ...branches[1], netVnd: 4_500_000 },
    ],
    byStaff: [
      { userId: id('e101'), name: 'Kỹ thuật viên Lan mẫu', netVnd: 7_000_000 },
      { userId: id('e102'), name: 'Bác sỹ Minh mẫu', netVnd: 5_500_000 },
    ],
    byKind: [
      { kind: 'service', netVnd: 7_000_000 },
      { kind: 'package', netVnd: 3_000_000 },
      { kind: 'product', netVnd: 2_500_000 },
      { kind: 'voucher', netVnd: 0 },
    ],
    unallocatedVnd: 0,
    bestSellers: [
      {
        productId: id('e103'),
        name: 'Serum phục hồi mẫu',
        collectedVnd: 2_500_000,
        soldQuantity: 5,
      },
    ],
  };
}

/** @param {number} openingVnd @param {number} issuedVnd @param {number} spentVnd @param {number} expiredVnd */
function balanceAmounts(openingVnd, issuedVnd, spentVnd, expiredVnd) {
  const closingVnd = openingVnd + issuedVnd - spentVnd - expiredVnd;
  return { openingVnd, issuedVnd, spentVnd, expiredVnd, voidedVnd: 0, closingVnd };
}

/** @param {URL} url */
function customerBalanceReport(url) {
  return {
    ...range(url),
    timeZone: 'Asia/Ho_Chi_Minh',
    ...balanceAmounts(12_000_000, 10_000_000, 3_000_000, 1_000_000),
    byBranch: [
      { ...branches[0], ...balanceAmounts(8_000_000, 6_000_000, 2_000_000, 1_000_000) },
      { ...branches[1], ...balanceAmounts(4_000_000, 4_000_000, 1_000_000, 0) },
    ],
  };
}

/** @param {number} returnValueVnd @param {number} conversionValueVnd @param {number} units */
function exchangeAmounts(returnValueVnd, conversionValueVnd, units) {
  return {
    restockedQuantity: 2 * units,
    discardedQuantity: units,
    serviceQuantity: units,
    returnValueVnd,
    convertedSessions: 3 * units,
    conversionValueVnd,
    reversedSessions: 0,
    reversedValueVnd: 0,
  };
}

/** @param {URL} url */
function returnsConversionsReport(url) {
  return {
    ...range(url),
    timeZone: 'Asia/Ho_Chi_Minh',
    ...exchangeAmounts(1_200_000, 2_400_000, 2),
    byBranch: [
      { ...branches[0], ...exchangeAmounts(800_000, 1_600_000, 1) },
      { ...branches[1], ...exchangeAmounts(400_000, 800_000, 1) },
    ],
  };
}

const customerDebtReport = { items: [], nextCursor: null, count: 3, totalDebtVnd: 4_200_000 };

/** @param {string} path @param {string} method */
export function overviewFixture(path, method) {
  const url = new URL(path, 'http://ui-shots.local');
  if (method !== 'GET') return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
  if (url.pathname === '/api/dashboard') return { status: 200, body: dashboard };
  if (url.pathname === '/api/appointments') {
    return { status: 200, body: { items: overviewAppointments, truncated: false } };
  }
  if (url.pathname === '/api/reports/appointments') {
    return { status: 200, body: appointmentReport(url) };
  }
  if (url.pathname === '/api/reports/response-times') {
    return { status: 200, body: responseReport(url) };
  }
  if (url.pathname === '/api/reports/campaigns') {
    return { status: 200, body: campaignTotalsReport };
  }
  if (url.pathname === '/api/reports/revenue') {
    return { status: 200, body: revenueReport(url) };
  }
  if (url.pathname === '/api/reports/customer-balance') {
    return { status: 200, body: customerBalanceReport(url) };
  }
  if (url.pathname === '/api/reports/returns-conversions') {
    return { status: 200, body: returnsConversionsReport(url) };
  }
  if (url.pathname === '/api/reports/customer-debt') {
    return { status: 200, body: customerDebtReport };
  }
  return { status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } };
}
