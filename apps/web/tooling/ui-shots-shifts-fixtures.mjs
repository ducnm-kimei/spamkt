// Fake My Day and shift-settings responses for screenshots only; never imported by product runtime code.
import { SCHEDULE_FIXTURE_DATE } from './ui-shots-schedule-fixtures.mjs';
import { settingsFixture } from './ui-shots-settings-fixtures.mjs';

export const SHIFTS_FIXTURE_DATE = SCHEDULE_FIXTURE_DATE;
export const SHIFTS_FIXTURE_PATTERNS = [
  '**/api/me/today',
  '**/api/me/schedule**',
  '**/api/tenant/booking',
  '**/api/branches/*/booking-settings',
  '**/api/branches/*/shift-templates**',
];

const TOMORROW = '2026-11-04';
const BRANCH_ID = '0199f000-0000-7000-8000-00000000b001';
/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;
/** @param {string} date @param {string} time */
const at = (date, time) => new Date(`${date}T${time}:00.000+07:00`).toISOString();

/** @param {string} n @param {string} start @param {string} end @param {object} extra */
const appointment = (n, start, end, extra) => ({
  id: id(`f1${n}`),
  branchId: BRANCH_ID,
  contactPhoneE164: '+84900000001',
  customer: { id: id(`e1${n}`), name: 'Khách mẫu A' },
  startsAt: at(SHIFTS_FIXTURE_DATE, start),
  endsAt: at(SHIFTS_FIXTURE_DATE, end),
  performerAckAt: null,
  resourceId: id('d101'),
  resourceName: 'Phòng 1 mẫu',
  serviceName: 'Chăm sóc da cơ bản',
  version: 1,
  ...extra,
});

const today = {
  date: SHIFTS_FIXTURE_DATE,
  offToday: null,
  appointments: [
    appointment('01', '08:30', '09:30', { status: 'confirmed', performerAckAt: null }),
    appointment('02', '09:30', '10:30', {
      status: 'confirmed',
      performerAckAt: at(SHIFTS_FIXTURE_DATE, '07:45'),
      contactPhoneE164: null,
      customer: { id: null, name: 'Khách mẫu B' },
    }),
    appointment('03', '10:30', '11:30', {
      status: 'checked_in',
      resourceId: null,
      resourceName: null,
      customer: { id: id('e103'), name: 'Khách mẫu C' },
      contactPhoneE164: '+84900000002',
    }),
    appointment('04', '13:00', '14:00', {
      status: 'in_progress',
      customer: { id: id('e104'), name: 'Khách mẫu D' },
      contactPhoneE164: '+84900000003',
    }),
    appointment('05', '15:00', '16:00', {
      status: 'completed',
      customer: { id: id('e105'), name: 'Khách mẫu E' },
      contactPhoneE164: '+84900000004',
    }),
  ],
  shifts: [
    {
      branchId: BRANCH_ID,
      workDate: SHIFTS_FIXTURE_DATE,
      startsAt: at(SHIFTS_FIXTURE_DATE, '08:00'),
      endsAt: at(SHIFTS_FIXTURE_DATE, '12:00'),
    },
    {
      branchId: BRANCH_ID,
      workDate: SHIFTS_FIXTURE_DATE,
      startsAt: at(SHIFTS_FIXTURE_DATE, '13:00'),
      endsAt: at(SHIFTS_FIXTURE_DATE, '17:00'),
    },
    {
      branchId: BRANCH_ID,
      workDate: TOMORROW,
      startsAt: at(TOMORROW, '09:00'),
      endsAt: at(TOMORROW, '18:00'),
    },
  ],
  timeOff: [],
};

const tenantBooking = {
  consentTextVersion: 'v1',
  publicEnabled: true,
  reminders: { reminder_24h: true, reminder_2h: false },
  messageTemplates: {
    confirmed: { isDefault: true, text: 'Lịch hẹn của bạn đã được xác nhận.' },
    proposed: { isDefault: true, text: 'Spa xin đề xuất thời gian khác cho lịch hẹn.' },
    received: { isDefault: true, text: 'Spa đã nhận yêu cầu đặt lịch của bạn.' },
    rejected: { isDefault: false, text: 'Rất tiếc, spa chưa thể nhận lịch hẹn này.' },
    reminder_24h: { isDefault: true, text: 'Nhắc lịch hẹn ngày mai của bạn.' },
    reminder_2h: { isDefault: true, text: 'Lịch hẹn của bạn bắt đầu sau 2 giờ.' },
  },
};

/** @param {string} branchId */
function shiftTemplates(branchId) {
  /** @param {string} startsLocal @param {string} endsLocal */
  const seg = (startsLocal, endsLocal) => ({ startsLocal, endsLocal });
  /**
   * @param {string} n
   * @param {string} name
   * @param {{ startsLocal: string, endsLocal: string }[]} segments
   * @param {string} status
   */
  const item = (n, name, segments, status) => ({
    id: id(`5a${n}`),
    branchId,
    name,
    segments,
    status,
    version: 1,
  });
  return {
    suggestable: false,
    items: [
      item('1', 'Ca sáng', [seg('08:00', '12:00')], 'active'),
      item('2', 'Ca hành chính', [seg('08:00', '12:00'), seg('13:00', '17:00')], 'active'),
      item('3', 'Ca cũ', [seg('09:00', '18:00')], 'archived'),
    ],
  };
}

/** @param {string} date @param {number} days */
const addDays = (date, days) =>
  new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

/** Own schedule: Mon-Fri 08:00-17:00 for 10 days, one exception day, three leave requests. */
/** @param {string} from */
const scheduleFor = (from) => {
  const days = [];
  for (let i = 0; i < 10; i += 1) {
    const date = addDays(from, i);
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const exception = i === 3;
    days.push({
      date,
      branchId: BRANCH_ID,
      source: exception ? 'exception' : 'weekly',
      segments: [
        {
          startsAt: at(date, '08:00'),
          endsAt: at(date, exception ? '12:00' : '17:00'),
        },
      ],
    });
  }
  /** @param {string} n @param {number} offset @param {string} status */
  const leave = (n, offset, status) => ({
    id: id(n),
    branchId: BRANCH_ID,
    startsAt: at(addDays(from, offset), '00:00'),
    endsAt: at(addDays(from, offset + 1), '00:00'),
    allDay: true,
    status,
    version: 1,
  });
  return {
    days,
    timeOff: [
      leave('e401', 5, 'approved'),
      leave('e402', 7, 'pending'),
      leave('e403', 8, 'rejected'),
    ],
  };
};

/** @param {string} path @param {string} method */
export function shiftsFixture(path, method) {
  const url = new URL(path, 'http://ui-shots.local');
  if (method !== 'GET') return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
  if (url.pathname === '/api/me/today') return { status: 200, body: today };
  if (url.pathname === '/api/me/schedule') {
    const from = url.searchParams.get('from');
    const valid = from !== null && /^\d{4}-\d{2}-\d{2}$/.test(from);
    return { status: 200, body: scheduleFor(valid ? from : SHIFTS_FIXTURE_DATE) };
  }
  if (url.pathname === '/api/tenant/booking') return { status: 200, body: tenantBooking };
  const match = /^\/api\/branches\/([^/]+)\/(booking-settings|shift-templates)$/.exec(url.pathname);
  if (match?.[2] === 'booking-settings') {
    const result = settingsFixture(path, method);
    if (result?.status !== 200) return result;
    return { status: 200, body: { ...result.body, useShifts: true } };
  }
  if (match?.[1] && match[2] === 'shift-templates') {
    return { status: 200, body: shiftTemplates(match[1]) };
  }
  return { status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } };
}
