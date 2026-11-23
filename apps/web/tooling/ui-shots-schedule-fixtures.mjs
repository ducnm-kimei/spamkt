// Fake work-schedule responses for screenshots only; never imported by product runtime code.
import {
  APPOINTMENTS_FIXTURE_DATE,
  APPOINTMENTS_FIXTURE_PATTERNS,
  FIXTURE_PERFORMERS,
  appointmentsFixture,
} from './ui-shots-appointments-fixtures.mjs';

export const SCHEDULE_FIXTURE_DATE = APPOINTMENTS_FIXTURE_DATE;
export const SCHEDULE_FIXTURE_PATTERNS = [
  '**/api/branches/*/shifts**',
  '**/api/branches/*/time-off**',
  ...APPOINTMENTS_FIXTURE_PATTERNS,
];

/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;
const third = { id: id('a593'), name: 'Kỹ thuật viên Hạ mẫu' };
const performers = [
  { userId: FIXTURE_PERFORMERS.lan.id, displayName: FIXTURE_PERFORMERS.lan.name, isDoctor: false },
  { userId: FIXTURE_PERFORMERS.minh.id, displayName: FIXTURE_PERFORMERS.minh.name, isDoctor: true },
  { userId: third.id, displayName: third.name, isDoctor: false },
];

/** @param {string} date @param {string} time */
const at = (date, time) => new Date(`${date}T${time}:00.000+07:00`).toISOString();
const days = ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07'];

/** @param {string} branchId */
function shiftItems(branchId) {
  /** @type {Array<{ id: string, branchId: string, userId: string, templateId: null, workDate: string, startsAt: string, endsAt: string, version: number }>} */
  const items = [];
  let n = 0;
  /** @param {string} userId @param {string} date @param {string} from @param {string} to */
  const add = (userId, date, from, to) => {
    n += 1;
    items.push({
      id: id(`a6${String(n).padStart(2, '0')}`),
      branchId,
      userId,
      templateId: null,
      workDate: date,
      startsAt: at(date, from),
      endsAt: at(date, to),
      version: 1,
    });
  };
  days.forEach((date, index) => {
    add(FIXTURE_PERFORMERS.lan.id, date, '08:00', '12:00');
    add(FIXTURE_PERFORMERS.lan.id, date, '13:00', '17:00');
    add(FIXTURE_PERFORMERS.minh.id, date, '09:00', '18:00');
    if (index % 2 === 0) add(third.id, date, '10:00', '16:00');
  });
  return items;
}

/** @param {string} branchId */
function timeOffItems(branchId) {
  /** @param {string} number @param {string} userId @param {string} date @param {'approved' | 'pending'} status */
  const item = (number, userId, date, status) => ({
    id: id(`a7${number}`),
    branchId,
    userId,
    requestedBy: userId,
    startsAt: at(date, '00:00'),
    endsAt: new Date(Date.parse(at(date, '00:00')) + 24 * 3_600_000).toISOString(),
    allDay: true,
    reason: null,
    status,
    decidedAt: null,
    decidedBy: null,
    decisionReason: null,
    version: 1,
  });
  return [
    item('01', third.id, '2026-11-04', 'approved'),
    item('02', FIXTURE_PERFORMERS.lan.id, '2026-11-05', 'pending'),
  ];
}

/** @param {string} path @param {string} method */
export function scheduleFixture(path, method) {
  const url = new URL(path, 'http://ui-shots.local');
  const branchMatch = /^\/api\/branches\/([^/]+)\/(shifts|time-off)$/.exec(url.pathname);
  if (!branchMatch) return appointmentsFixture(path, method);
  if (method !== 'GET') return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };

  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  if (!from || !to || !Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to))) {
    return { status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } };
  }
  const lower = Date.parse(from);
  const upper = Date.parse(to);
  /** @param {{ startsAt: string }} entry */
  const inRange = ({ startsAt }) => {
    const time = Date.parse(startsAt);
    return time >= lower && time < upper;
  };
  const branchId = decodeURIComponent(branchMatch[1] ?? '');
  if (branchMatch[2] === 'shifts') {
    return {
      status: 200,
      body: { items: shiftItems(branchId).filter(inRange), performers, performersTruncated: false },
    };
  }
  return { status: 200, body: { items: timeOffItems(branchId).filter(inRange) } };
}
