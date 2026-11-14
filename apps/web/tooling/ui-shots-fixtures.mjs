// Fake screenshot data only; never imported by the product runtime.
export const INBOX_FIXTURE_CONVERSATION_ID = '0199f000-0000-7000-8000-00000000c001';
const instant = '2026-11-03T08:00:00.000Z';
/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;
const branchId = id('b001');
const channelAccountId = id('a001');
const customerId = id('d001');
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
  status: ['open', 'new', 'waiting', 'done', 'new', 'open'][index],
  // S3-16d; US-INB-14/15; brainstorm §3.7; invariant 7: neutral SLA fixture.
  // S3-17c: the first row shows the overdue badge in the shots (the minutes follow the clock).
  awaitingReplySince: index === 0 ? '2026-11-03T07:28:00.000Z' : null,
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
  channelAccount: { id: channelAccountId, displayName: 'Hoa Mai Q1', removed: false },
  customer: {
    id: customerId,
    displayName: 'Khách Mây mẫu',
    primaryBranchId: branchId,
    primaryBranchName: 'Cơ sở Q1',
    phone: '09xx xxx 123',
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

/** @param {string} path @param {string} method */
export function inboxFixture(path, method) {
  const pathname = path.split('?')[0] ?? '';
  const thread = `/api/conversations/${INBOX_FIXTURE_CONVERSATION_ID}`;
  if (method === 'GET') {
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
