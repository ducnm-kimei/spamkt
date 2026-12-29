// Fake screenshot data only; never imported by the product runtime.
export const INBOX_FIXTURE_CONVERSATION_ID = '0199f000-0000-7000-8000-00000000c001';
export const INBOX_FIXTURE_CUSTOMER_ID = '0199f000-0000-7000-8000-00000000d001';
export const BOOKING_FIXTURE_TOKEN = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
export const BOOKING_PROPOSAL_FIXTURE_TOKEN = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
export const BOOKING_EXACT_FIXTURE_TOKEN = 'C'.repeat(43);
const instant = '2026-11-03T08:00:00.000Z';
/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;
const branchId = id('b001');
const channelAccountId = id('a001');
const customerId = INBOX_FIXTURE_CUSTOMER_ID;
const names = [
  'Khách Mây mẫu',
  'Khách Nắng mẫu',
  'Nhóm mẫu',
  '0912 xxx 678',
  null,
  'Khách Gió mẫu',
];
const items = names.map((name, index) => ({
  id: id(`c00${index + 1}`),
  branchId,
  branchName: 'Cơ sở Q1',
  channelAccountId,
  threadType: index === 2 ? 'group' : 'user',
  customerId: index === 2 ? null : customerId,
  name,
  avatarName: name,
  status: ['open', 'new', 'waiting', 'done', 'new', 'open'][index],
  // S3-16d; US-INB-14/15; brainstorm §3.7; invariant 7: neutral SLA fixture.
  // S3-17c: the first row shows the overdue badge in the shots (the minutes follow the clock).
  awaitingReplySince: index === 0 ? '2026-11-03T07:28:00.000Z' : null,
  avatarUrl: null,
  slaOverdue: index === 0,
  lastMessageAt: `2026-11-03T07:${50 - index}:00.000Z`,
  lastMessagePreview:
    index === 4 ? null : ['Cảm ơn spa nhé.', 'Spa đã nhận lời nhắn của bạn.'][index % 2],
  lastMessageDirection: index % 2 === 0 ? 'inbound' : 'outbound',
  unreadCount: [2, 0, 100, 0, 2, 0][index],
}));
const detail = {
  ...items[0],
  statusAt: instant,
  canSend: true,
  canViewRecalled: false,
  channelAccount: {
    id: channelAccountId,
    displayName: 'Hoa Mai Q1',
    removed: false,
    needsReconnect: false,
  },
  customer: {
    id: customerId,
    displayName: 'Khách Mây mẫu',
    phone: '09xx xxx 123',
    optedOut: false,
  },
};
const texts = [
  'Chào spa, mình muốn hỏi giờ mở cửa.',
  'Spa mở cửa từ sáng, bạn nhé.',
  'Mình sẽ ghé vào chiều mai.\nMình đi cùng một người bạn.\nNhờ spa xác nhận thời gian phù hợp giúp mình nhé.',
  'Spa đã nhận lời nhắn của bạn.',
  'Mình nhắn từ điện thoại của spa.',
  'Spa đang kiểm tra lịch giúp bạn.',
  'Spa sẽ phản hồi sớm nhé.',
  'Cảm ơn spa nhé.',
];
const messages = texts
  .map((text, index) => ({
    id: id(`e00${index + 1}`),
    sentAt: `2026-11-0${index < 3 ? 2 : 3}T07:${40 + index}:00.000Z`,
    direction: [0, 2, 7].includes(index) ? 'inbound' : 'outbound',
    origin: [0, 2, 7].includes(index) ? 'customer' : index === 4 ? 'other_device' : 'staff',
    contentKind: 'text',
    text,
    recalled: false,
    sendStatus: [0, 2, 7].includes(index)
      ? null
      : index === 5
        ? 'failed'
        : index === 6
          ? 'unknown'
          : index === 3
            ? 'queued'
            : 'sent',
    sendError: index === 5 ? 'temporary' : null,
    externalMessageId: null,
    sentBy: [1, 3, 5, 6].includes(index) ? { id: id('f001'), name: 'Nhân viên mẫu' } : null,
    senderName: null,
    attachments: [],
  }))
  .reverse();
// S3-17e: two fake internal notes (the first can still be deleted), newest first.
const notes = [
  {
    id: id('n002'),
    conversationId: INBOX_FIXTURE_CONVERSATION_ID,
    createdAt: '2026-11-03T07:46:30.000Z',
    author: { id: id('f001'), name: 'Nhân viên mẫu' },
    body: 'Khách đi cùng bạn, cần chuẩn bị hai giường.',
    deleted: false,
    canDelete: true,
    mentions: [],
  },
  {
    id: id('n001'),
    conversationId: INBOX_FIXTURE_CONVERSATION_ID,
    createdAt: '2026-11-02T07:42:30.000Z',
    author: { id: id('f002'), name: 'Quản lý mẫu' },
    body: 'Nhờ @Nhân viên mẫu gọi xác nhận lịch.',
    deleted: false,
    canDelete: false,
    mentions: [{ userId: id('f001'), name: 'Nhân viên mẫu' }],
  },
];

/** @param {number} now @param {number} days */
function upcomingAppointment(now, days) {
  const hourMs = 60 * 60_000;
  const ictOffset = 7 * hourMs;
  const localStart = new Date(now + days * 24 * hourMs + ictOffset);
  localStart.setUTCHours(days === 1 ? 9 : 10, 0, 0, 0);
  const startsAt = new Date(localStart.valueOf() - ictOffset);
  const endsAt = new Date(startsAt.valueOf() + hourMs);
  const blockedUntil = new Date(endsAt.valueOf() + 15 * 60_000);
  return {
    id: id(days === 1 ? 'a601' : 'a602'),
    branchId,
    serviceId: id('a551'),
    performerUserId: id('a591'),
    resourceId: null,
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString(),
    blockedUntil: blockedUntil.toISOString(),
    version: 1,
    status: days === 1 ? 'confirmed' : 'pending',
    serviceName: 'Chăm sóc da cơ bản',
    performerName: 'Kỹ thuật viên Lan mẫu',
    contactName: null,
    contactPhoneE164: null,
    customerNote: null,
    internalNote: null,
    source: 'staff',
    customerNotNotified: false,
    customer: { id: customerId, name: 'Khách Mây mẫu' },
  };
}

/** @param {string} path @param {string} method @param {number} [now] */
export function inboxFixture(path, method, now = Date.now()) {
  const pathname = path.split('?')[0] ?? '';
  const thread = `/api/conversations/${INBOX_FIXTURE_CONVERSATION_ID}`;
  if (method === 'GET') {
    if (pathname === `/api/customers/${INBOX_FIXTURE_CUSTOMER_ID}/appointments`)
      return {
        status: 200,
        body: {
          items: [upcomingAppointment(now, 1), upcomingAppointment(now, 2)],
          nextCursor: null,
        },
      };
    if (pathname === `/api/customers/${INBOX_FIXTURE_CUSTOMER_ID}/portal`)
      return {
        status: 200,
        body: {
          state: 'available',
          hasAccount: false,
          used: false,
          lastLoginAt: null,
          liveSessions: 0,
          phones: [{ identityId: id('e712'), masked: '09xx xxx 123' }],
        },
      };
    if (pathname === '/api/conversations')
      return { status: 200, body: { items, nextCursor: null } };
    if (pathname === '/api/conversations/counts') return { status: 200, body: { unassigned: 3 } };
    if (pathname === thread) return { status: 200, body: detail };
    if (pathname === `${thread}/messages`)
      return { status: 200, body: { items: messages, nextCursor: null } };
    if (pathname === `${thread}/notes`)
      return { status: 200, body: { items: notes, nextCursor: null } };
    if (pathname === '/api/channel-accounts/status')
      return {
        status: 200,
        body: {
          items: [
            { channelAccountId, branchId, branchName: 'Cơ sở Q1', status: 'ok' },
            {
              channelAccountId: id('a002'),
              branchId: id('b002'),
              branchName: 'Cơ sở Q2',
              status: 'ok',
            },
          ],
          nextCursor: null,
          asOf: instant,
        },
      };
  }
  if (method === 'POST') {
    if (pathname === `${thread}/read`)
      return {
        status: 200,
        body: {
          conversationId: INBOX_FIXTURE_CONVERSATION_ID,
          lastReadAt: instant,
          unreadCount: 0,
        },
      };
    if (pathname === `${thread}/portal-code`)
      return {
        status: 201,
        body: {
          codeId: id('e711'),
          expiresAt: new Date(now + 5 * 60_000).toISOString(),
          masked: 'XXXXXX',
          delivery: 'sent',
        },
      };
    // Fake screenshot code, not a real credential.
    if (pathname === `/api/customers/${INBOX_FIXTURE_CUSTOMER_ID}/portal/code/${id('e711')}/reveal`)
      return {
        status: 200,
        body: { code: '246810', expiresAt: new Date(now + 5 * 60_000).toISOString() },
      };
    if (
      pathname === `${thread}/done` ||
      pathname === `${thread}/messages` ||
      /^\/api\/messages\/[^/]+\/retry$/.test(pathname)
    ) {
      return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
    }
  }
  return null;
}

const bookingServiceId = '0199f000-0000-7000-8000-00000000b101';
const bookingPerformerId = '0199f000-0000-7000-8000-00000000b201';
const bookingView = {
  kind: 'booking',
  tenant: { name: 'Spa Hoa Sen' },
  branch: {
    name: 'Cơ sở Quận 1',
    openingHoursToday: [{ opensAt: '08:00', closesAt: '20:00' }],
  },
  customer: { displayName: 'Ngọc Anh', phoneMasked: '09xx xxx 123' },
  services: [
    {
      id: bookingServiceId,
      name: 'Chăm sóc da cơ bản',
      durationMinutes: 60,
      requiresDoctor: false,
      referencePriceVnd: 350000,
    },
    {
      id: '0199f000-0000-7000-8000-00000000b102',
      name: 'Tư vấn da chuyên sâu',
      durationMinutes: 45,
      requiresDoctor: true,
    },
  ],
  performers: [{ id: bookingPerformerId, displayName: 'Mai Linh' }],
  consent: {
    version: 'v1',
    text: 'Tôi đồng ý cung cấp thông tin để Spa Hoa Sen liên hệ xác nhận lịch',
  },
  booking: { minDate: '2099-01-01', maxDate: '2099-01-30' },
  link: { expiresAt: '2099-12-31T23:59:59.000Z' },
};
const bookingSlots = {
  slots: [
    ['08:00', '09:00'],
    ['09:00', '10:00'],
    ['10:00', '11:00'],
    ['13:00', '14:00'],
    ['14:00', '15:00'],
    ['15:00', '16:00'],
  ].map(([starts, ends]) => ({
    startsAt: `2099-01-01T${starts}:00.000Z`,
    endsAt: `2099-01-01T${ends}:00.000Z`,
  })),
  startMode: 'step',
  exactStartAllowed: false,
  slotStepMinutes: 15,
};

/** @param {string} path @param {string} method @param {number} [now] */
export function bookingFixture(path, method, now = Date.now()) {
  const url = new URL(path, 'http://ui-shots.local');
  const exact = url.pathname.startsWith(`/api/public/booking/${BOOKING_EXACT_FIXTURE_TOKEN}`);
  const base = `/api/public/booking/${exact ? BOOKING_EXACT_FIXTURE_TOKEN : BOOKING_FIXTURE_TOKEN}`;
  const firstSlot = bookingSlots.slots[0];
  if (method === 'GET') {
    if (url.pathname === base) return { status: 200, body: bookingView };
    if (url.pathname === `${base}/slots`)
      return {
        status: 200,
        body: exact
          ? { ...bookingSlots, startMode: 'exact', exactStartAllowed: true }
          : bookingSlots,
      };
    if (url.pathname === `/api/public/booking/${BOOKING_PROPOSAL_FIXTURE_TOKEN}`)
      return {
        status: 200,
        body: {
          kind: 'proposal',
          tenant: bookingView.tenant,
          branch: bookingView.branch,
          service: { name: 'Chăm sóc da cơ bản', durationMinutes: 60 },
          originalStartsAt: '2099-01-01T07:00:00.000Z',
          proposedStartsAt: '2099-01-01T09:00:00.000Z',
          confirmBefore: '2099-12-31T23:59:59.000Z',
        },
      };
  }
  if (method === 'POST' && firstSlot) {
    if (url.pathname === `${base}/hold`)
      return {
        status: 200,
        body: { ...firstSlot, expiresAt: new Date(now + 15 * 60_000).toISOString() },
      };
    if (url.pathname === `${base}/requests`)
      return {
        status: 200,
        body: {
          status: 'pending',
          startsAt: firstSlot.startsAt,
          serviceName: 'Chăm sóc da cơ bản',
        },
      };
  }
  return undefined;
}
