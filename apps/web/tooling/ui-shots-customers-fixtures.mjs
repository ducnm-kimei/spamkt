// Fake customer responses for screenshots only; never imported by product runtime code.
/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;
export const CUSTOMER_FIXTURE_ID = id('e101');
export const CUSTOMER_FIXTURE_PATTERNS = [
  '**/api/customers**',
  '**/api/customer-fields**',
  '**/api/customer-tags**',
  '**/api/reports/customer-debt**',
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

/** @param {number} index */
const customerAt = (index) => /** @type {typeof customers[number]} */ (customers[index]);
const debtors = [
  { customerId: customerAt(0).id, name: customerAt(0).name, debtVnd: 4_500_000 },
  { customerId: customerAt(2).id, name: customerAt(2).name, debtVnd: 2_000_000 },
  { customerId: customerAt(1).id, name: null, debtVnd: 900_000 },
];

const branch = { branchId: id('e901'), branchName: 'Cơ sở mẫu' };
const staff = { id: sale.userId, name: sale.name };

/** @param {string} suffix @param {object} line @param {number} totalVnd */
const order = (suffix, line, totalVnd) => ({
  id: id(suffix),
  ...branch,
  status: 'active',
  cancelReason: null,
  version: 1,
  createdBy: staff.id,
  createdByName: staff.name,
  createdAt: CREATED_AT,
  totalVnd,
  items: [line],
});
const orders = [
  order(
    'a1b2',
    {
      id: id('e911'),
      kind: 'package',
      serviceId: id('e921'),
      serviceName: 'Liệu trình trẻ hóa mẫu',
      customerPackageId: id('e931'),
      unitPriceVnd: 18_500_000,
    },
    18_500_000,
  ),
  order(
    'c3d4',
    {
      id: id('e912'),
      kind: 'service',
      serviceId: id('e922'),
      serviceName: 'Peel da sinh học',
      customerPackageId: null,
      unitPriceVnd: 1_850_000,
    },
    1_850_000,
  ),
];

/** @param {string} suffix @param {string} orderId @param {number} amountVnd @param {'cash' | 'transfer' | 'card'} method */
const payment = (suffix, orderId, amountVnd, method) => ({
  id: id(suffix),
  orderId: id(orderId),
  ...branch,
  amountVnd,
  method,
  kind: 'payment',
  reversesPaymentId: null,
  reason: null,
  actorUserId: staff.id,
  actorName: staff.name,
  createdAt: AS_OF,
  reversed: false,
});
const payments = [
  payment('e941', 'a1b2', 8_000_000, 'cash'),
  payment('e942', 'a1b2', 6_000_000, 'transfer'),
  payment('e943', 'c3d4', 1_850_000, 'card'),
];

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
  if (pathname === '/api/reports/customer-debt') {
    const totalDebtVnd = debtors.reduce((sum, one) => sum + one.debtVnd, 0);
    return {
      status: 200,
      body: { items: debtors, nextCursor: null, count: debtors.length, totalDebtVnd },
    };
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
  const billed = item.id === CUSTOMER_FIXTURE_ID;
  if (match[2] === 'orders') {
    return { status: 200, body: { items: billed ? orders : [], nextCursor: null } };
  }
  if (match[2] === 'payments') {
    return { status: 200, body: { items: billed ? payments : [], nextCursor: null } };
  }
  if (match[2] === 'billing') {
    return {
      status: 200,
      body: {
        orderedVnd: billed ? 20_350_000 : 0,
        collectedVnd: billed ? 15_850_000 : 0,
        debtVnd: billed ? 4_500_000 : 0,
        creditVnd: 0,
      },
    };
  }
  if (match[2] === 'appointments') return { status: 200, body: { items: [], nextCursor: null } };
  return notFound;
}
