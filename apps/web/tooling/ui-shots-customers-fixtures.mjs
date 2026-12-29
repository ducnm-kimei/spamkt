// Fake customer responses for screenshots only; never imported by product runtime code.
/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;
export const CUSTOMER_FIXTURE_ID = id('e101');
export const CUSTOMER_EMPTY_FIXTURE_ID = id('e102');
export const CUSTOMER_ERROR_FIXTURE_ID = id('e103');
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
  avatarName: `Khách mẫu ${letter}`,
  phone: '09xx xxx 123',
  avatarUrl: null,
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
  avatarUrl: null,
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
      serviceId: null,
      serviceName: null,
      packageTitle: 'Liệu trình trẻ hóa mẫu',
      voucherId: null,
      voucherName: null,
      faceValueVnd: null,
      validDays: null,
      customerPackageId: id('e931'),
      unitPriceVnd: 18_500_000,
      quantity: 1,
      productId: null,
      productName: null,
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
      packageTitle: null,
      voucherId: null,
      voucherName: null,
      faceValueVnd: null,
      validDays: null,
      customerPackageId: null,
      unitPriceVnd: 1_850_000,
      quantity: 1,
      productId: null,
      productName: null,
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

/** @param {string} suffix @param {string} serviceName @param {number} sessionsIncluded @param {number} used */
const packageItem = (suffix, serviceName, sessionsIncluded, used) => ({
  id: id(suffix),
  serviceId: id(`ed${suffix.slice(2)}`),
  serviceName,
  sessionsIncluded,
  used,
  remaining: sessionsIncluded - used,
  priceVnd: null,
});
/**
 * Totals and displayStatus follow `summarizeCustomerPackage` (vnToday 2026-11-03).
 * @param {string} suffix
 * @param {{ title: string, status: 'active' | 'completed' | 'cancelled', expiresOn: string | null, referencePriceVnd: number | null, branch: boolean, cancelReason?: string | null, items: ReturnType<typeof packageItem>[] }} input
 */
const customerPackage = (suffix, input) => {
  const totalSessions = input.items.reduce((sum, one) => sum + one.sessionsIncluded, 0);
  const usedSessions = input.items.reduce((sum, one) => sum + one.used, 0);
  const remainingSessions = totalSessions - usedSessions;
  const expired = input.expiresOn !== null && input.expiresOn < '2026-11-03';
  const nearEmpty = input.status === 'active' && !expired && remainingSessions <= 1;
  const displayStatus =
    input.status !== 'active'
      ? input.status
      : expired
        ? 'expired'
        : nearEmpty
          ? 'near_empty'
          : 'active';
  return {
    id: id(suffix),
    title: input.title,
    kind: 'sessions',
    validDays: null,
    ...(input.branch ? branch : { branchId: null, branchName: null }),
    expiresOn: input.expiresOn,
    referencePriceVnd: input.referencePriceVnd,
    internalNote: null,
    status: input.status,
    displayStatus,
    cancelReason: input.cancelReason ?? null,
    version: 1,
    createdBy: staff.id,
    createdByName: staff.name,
    createdAt: CREATED_AT,
    totalSessions,
    usedSessions,
    remainingSessions,
    nearEmpty,
    items: input.items,
  };
};
const packages = [
  customerPackage('ea01', {
    title: 'Liệu trình trẻ hóa mẫu',
    status: 'active',
    expiresOn: '2027-03-31',
    referencePriceVnd: 18_500_000,
    branch: false,
    items: [packageItem('eb01', 'Chăm sóc da', 2, 2), packageItem('eb02', 'Điều trị nám', 4, 3)],
  }),
  customerPackage('ea02', {
    title: 'Liệu trình triệt lông mẫu',
    status: 'active',
    // Five Vietnam days ahead of the real clock, so the shot shows the expiry warning.
    expiresOn: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(
      new Date(Date.now() + 5 * 86_400_000),
    ),
    referencePriceVnd: null,
    branch: true,
    items: [
      packageItem('eb03', 'Triệt lông nách', 6, 2),
      packageItem('eb04', 'Triệt lông chân', 4, 2),
    ],
  }),
  customerPackage('ea03', {
    title: 'Liệu trình gội đầu mẫu',
    status: 'completed',
    expiresOn: null,
    referencePriceVnd: 2_000_000,
    branch: true,
    items: [packageItem('eb05', 'Gội đầu dưỡng sinh', 5, 5)],
  }),
  customerPackage('ea04', {
    title: 'Liệu trình massage mẫu',
    status: 'cancelled',
    expiresOn: null,
    referencePriceVnd: 3_000_000,
    branch: true,
    cancelReason: 'Khách chuyển nơi ở',
    items: [packageItem('eb06', 'Massage thư giãn', 4, 1)],
  }),
];
/** @param {string} suffix @param {string} itemId @param {string} serviceName @param {'auto' | 'manual_use' | 'manual_reversal'} kind @param {{ reason?: string | null, reversed?: boolean, reversesUsageId?: string | null }} [extra] */
const usage = (suffix, itemId, serviceName, kind, extra = {}) => ({
  id: id(suffix),
  itemId: id(itemId),
  serviceName,
  kind,
  sessions: null,
  balanceVnd: null,
  appointmentId: null,
  reversesUsageId: extra.reversesUsageId ?? null,
  reversed: extra.reversed ?? false,
  reason: extra.reason ?? null,
  actorUserId: staff.id,
  actorName: staff.name,
  createdAt: AS_OF,
});
const p1Usages = [
  usage('ec01', 'eb01', 'Chăm sóc da', 'auto'),
  usage('ec02', 'eb02', 'Điều trị nám', 'manual_use', { reason: 'Khách đến không đặt lịch' }),
  usage('ec03', 'eb02', 'Điều trị nám', 'manual_use', { reversed: true, reason: 'Ghi nhầm' }),
  usage('ec04', 'eb02', 'Điều trị nám', 'manual_reversal', {
    reversesUsageId: id('ec03'),
    reason: 'Ghi nhầm',
  }),
];

const zaloReachAccounts = [
  { suffix: 'ee01', name: 'Zalo mẫu A', reach: 'conversation', conversationId: id('ee11') },
  { suffix: 'ee02', name: 'Zalo mẫu B', reach: 'known', conversationId: null },
  { suffix: 'ee03', name: 'Zalo mẫu C', reach: 'unknown', conversationId: null },
].map(({ suffix, name, reach, conversationId }) => ({
  channelAccountId: id(suffix),
  displayName: name,
  reach,
  conversationId,
  needsReconnect: false,
}));

/** @param {string} path @param {string} method */
export function customersFixture(path, method) {
  const url = new URL(path, 'http://ui-shots.local');
  const pathname = url.pathname;
  if (method === 'POST' && pathname === `/api/customers/${CUSTOMER_FIXTURE_ID}/portal/code`) {
    return {
      status: 201,
      body: {
        codeId: '00000000-0000-7000-8000-0000000000c1',
        masked: 'XXXXXX',
        purpose: 'register',
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        phoneMasked: '09xx xxx 123',
      },
    };
  }
  if (method === 'GET' && pathname === `/api/customers/${CUSTOMER_FIXTURE_ID}/portal`) {
    return { status: 200, body: portalStatus };
  }
  if (
    method === 'POST' &&
    pathname ===
      `/api/customers/${CUSTOMER_FIXTURE_ID}/portal/code/00000000-0000-7000-8000-0000000000c1/reveal`
  ) {
    // Fake screenshot code, not a real credential.
    return {
      status: 200,
      body: { code: '246810', expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() },
    };
  }
  if (method !== 'GET') return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
  const notFound = { status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } };
  if (pathname === '/api/customers') {
    // The full fake phone finds nobody, so the "Tìm trên Zalo" button appears.
    const items = url.searchParams.get('q') === '0900000000' ? [] : customers;
    return { status: 200, body: { items, nextCursor: null } };
  }
  if (pathname === `/api/customers/${CUSTOMER_FIXTURE_ID}/zalo-accounts`) {
    return { status: 200, body: { items: zaloReachAccounts } };
  }
  if (pathname === '/api/customers/zalo-lookups/accounts') {
    return {
      status: 200,
      body: {
        items: zaloReachAccounts.slice(0, 2).map(({ channelAccountId, displayName }) => ({
          channelAccountId,
          displayName,
          needsReconnect: false,
        })),
      },
    };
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
  const usages = /^\/api\/customers\/([^/]+)\/packages\/([^/]+)\/usages$/.exec(pathname);
  if (usages) {
    const rows = usages[1] === CUSTOMER_FIXTURE_ID && usages[2] === id('ea01') ? p1Usages : [];
    return { status: 200, body: { items: rows, nextCursor: null } };
  }
  const match = /^\/api\/customers\/([^/]+)(?:\/([a-z-]+))?$/.exec(pathname);
  const item = match && customers.find((one) => one.id === match[1]);
  if (!match || !item) return notFound;
  if (match[2] === undefined) return { status: 200, body: detail(item) };
  if (match[2] === 'packages') {
    if (item.id === CUSTOMER_ERROR_FIXTURE_ID) {
      return { status: 500, body: { code: 'UI_SHOTS_ERROR' } };
    }
    const items = item.id === CUSTOMER_FIXTURE_ID ? packages : [];
    return { status: 200, body: { items, nextCursor: null } };
  }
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
        creditAvailableVnd: 0,
        cashCreditVnd: 0,
        grantCreditVnd: 0,
        grantAppliedVnd: 0,
        grants: [],
      },
    };
  }
  if (match[2] === 'appointments') return { status: 200, body: { items: [], nextCursor: null } };
  return notFound;
}
