// Fake customer responses for screenshots only; never imported by product runtime code.
/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;
export const CUSTOMER_FIXTURE_ID = id('e101');
export const CUSTOMER_FIXTURE_PATTERNS = [
  '**/api/customers**',
  '**/api/customer-fields**',
  '**/api/customer-tags**',
];

const CREATED_AT = '2026-10-20T01:00:00.000Z';
const AS_OF = '2026-11-03T02:00:00.000Z';
const tags = [
  { id: id('e501'), name: 'Nhãn mẫu A', color: 'rose' },
  { id: id('e502'), name: 'Nhãn mẫu B', color: 'sky' },
];
const sale = { userId: id('e601'), name: 'Nhân viên mẫu' };
const stages = ['consulting', 'booked', 'in_treatment', 'dormant'];
const tiers = ['new', 'loyal', 'vip'];

const customers = ['A', 'B', 'C', 'D', 'E'].map((letter, index) => ({
  id: id(`e10${index + 1}`),
  name: `Khách mẫu ${letter}`,
  phone: '09xx xxx 123',
  saleAssignees: index % 2 === 0 ? [sale] : [],
  source: index % 2 === 0 ? 'zalo' : 'import',
  stage: stages[index % stages.length],
  tags: index % 2 === 0 ? [tags[0]] : [],
  tier: tiers[index % tiers.length],
  createdAt: CREATED_AT,
}));

const detail = (/** @type {typeof customers[number]} */ item) => ({
  id: item.id,
  fullName: item.name,
  displayName: item.name,
  address: null,
  birthDate: null,
  gender: 'unknown',
  assignees: item.saleAssignees.map((one) => ({ kind: 'sale', ...one })),
  canEdit: true,
  canRevealPhone: false,
  conversations: [],
  customFields: {},
  identities: [{ id: id('e701'), kind: 'phone', phone: item.phone }],
  mergedFromId: null,
  optOutSource: null,
  optedOut: false,
  optedOutAt: null,
  phone: item.phone,
  source: item.source,
  stage: item.stage,
  tags: item.tags.map((tag) => ({ ...tag, archived: false })),
  tier: item.tier,
  createdAt: CREATED_AT,
  updatedAt: AS_OF,
  version: 1,
});

/** @param {string} suffix @param {string} name @param {'sent' | 'failed'} status @param {string} at */
const campaignItem = (suffix, name, status, at) => ({
  kind: 'campaign',
  id: id(suffix),
  campaignName: name,
  status,
  at,
});
const timeline = [
  campaignItem('e801', 'Chăm sóc sau dịch vụ mẫu', 'sent', '2026-11-02T03:00:00.000Z'),
  campaignItem('e802', 'Chuỗi chào mừng khách mẫu', 'sent', '2026-10-30T03:00:00.000Z'),
  campaignItem('e803', 'Tái kết nối khách mẫu', 'failed', '2026-10-25T03:00:00.000Z'),
];

const portalStatus = {
  state: 'available',
  hasAccount: false,
  used: true,
  lastLoginAt: '2026-11-03T02:00:00.000Z',
  liveSessions: 1,
  phones: [{ identityId: id('e702'), masked: '09xx xxx 123' }],
};

/** @param {string} path @param {string} method */
export function customersFixture(path, method) {
  const url = new URL(path, 'http://ui-shots.local');
  const pathname = url.pathname;
  if (method === 'POST' && pathname === `/api/customers/${CUSTOMER_FIXTURE_ID}/portal/code`) {
    return {
      status: 201,
      body: {
        code: '000000',
        purpose: 'register',
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        phoneMasked: '09xx xxx 123',
      },
    };
  }
  if (method === 'GET' && pathname === `/api/customers/${CUSTOMER_FIXTURE_ID}/portal`) {
    return { status: 200, body: portalStatus };
  }
  if (method !== 'GET') return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
  const notFound = { status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } };
  if (pathname === '/api/customers') {
    return { status: 200, body: { items: customers, nextCursor: null } };
  }
  if (pathname === '/api/customers/duplicates') return { status: 200, body: { items: [] } };
  if (pathname === '/api/customer-fields') return { status: 200, body: { items: [] } };
  if (pathname === '/api/customer-tags') {
    return {
      status: 200,
      body: { items: tags.map((tag) => ({ ...tag, archived: false, updatedAt: AS_OF })) },
    };
  }
  const match = /^\/api\/customers\/([^/]+)(?:\/([a-z-]+))?$/.exec(pathname);
  const item = match && customers.find((one) => one.id === match[1]);
  if (!match || !item) return notFound;
  if (match[2] === undefined) return { status: 200, body: detail(item) };
  if (match[2] === 'timeline') {
    const kinds = url.searchParams.get('kinds');
    const items = kinds === null || kinds === 'campaign' ? timeline : [];
    return { status: 200, body: { items, nextCursor: null } };
  }
  if (match[2] === 'appointments') return { status: 200, body: { items: [], nextCursor: null } };
  return notFound;
}
