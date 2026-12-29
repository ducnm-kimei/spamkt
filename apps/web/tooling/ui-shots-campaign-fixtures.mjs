// Fake campaign responses for screenshots only; never imported by product runtime code.
/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;
export const CAMPAIGN_FIXTURE_ID = id('c101');
export const SEGMENT_FIXTURE_ID = id('c201');
export const CAMPAIGN_FIXTURE_PATTERNS = [
  '**/api/campaigns**',
  '**/api/segments**',
  '**/api/tenant/campaign',
  '**/api/channel-accounts/health**',
  '**/api/customer-tags',
  '**/api/customers/lookup',
];

const CREATED_AT = '2026-11-02T01:00:00.000Z';
const APPROVED_AT = '2026-11-02T03:00:00.000Z';
const STARTS_AT = '2026-11-03T01:00:00.000Z';
const AS_OF = '2026-11-03T02:00:00.000Z';
const rules = {
  sendWindowStart: '08:00',
  sendWindowEnd: '20:00',
  maxPerCustomer7d: 2,
  autoPauseErrorPct: 10,
};

/** @param {string} suffix @param {string} status @param {string} name @param {boolean} [otherBranch] */
function campaign(suffix, status, name, otherBranch = false) {
  const approved = !['draft', 'pending_approval'].includes(status);
  const segment = segments[otherBranch ? 1 : 0];
  if (!segment) throw new Error('UI_SHOTS_SEGMENT_NOT_FOUND');
  return {
    id: id(suffix),
    branchId: id(otherBranch ? 'd102' : 'd101'),
    channelAccountId: id(otherBranch ? 'c302' : 'c301'),
    kind: 'broadcast',
    name,
    status,
    segmentId: segment.id,
    template: 'Spa gửi bạn lời chúc an vui và hẹn gặp lại trong buổi chăm sóc sắp tới.',
    filterSnapshot: approved ? structuredClone(segment.filter) : null,
    filterVersion: approved ? 1 : null,
    rulesSnapshot: approved ? rules : null,
    startsAt: status === 'draft' ? null : STARTS_AT,
    createdBy: id('c601'),
    approvedBy: approved ? id('c602') : null,
    approvedAt: approved ? APPROVED_AT : null,
    rejectionReason: null,
    pausedBy: null,
    pauseReason: null,
    pausedAt: null,
    editedSinceApproval: false,
    completedAt: null,
    cancelledAt: null,
    version: 1,
    createdAt: CREATED_AT,
    updatedAt: AS_OF,
    recipientCounts: { pending: 0, queued: 0, sent: 0, unknown: 0, failed: 0, skipped: 0 },
  };
}

const history = [
  {
    fromStatus: null,
    toStatus: 'draft',
    actorUserId: id('c601'),
    reasonCode: null,
    createdAt: CREATED_AT,
  },
  {
    fromStatus: 'draft',
    toStatus: 'pending_approval',
    actorUserId: id('c601'),
    reasonCode: null,
    createdAt: '2026-11-02T02:00:00.000Z',
  },
  {
    fromStatus: 'pending_approval',
    toStatus: 'scheduled',
    actorUserId: id('c602'),
    reasonCode: null,
    createdAt: APPROVED_AT,
  },
  {
    fromStatus: 'scheduled',
    toStatus: 'running',
    actorUserId: null,
    reasonCode: null,
    createdAt: STARTS_AT,
  },
  {
    fromStatus: 'running',
    toStatus: 'auto_paused',
    actorUserId: null,
    reasonCode: 'error_rate',
    createdAt: AS_OF,
  },
];

const segments = [
  {
    id: SEGMENT_FIXTURE_ID,
    name: 'Khách thân thiết mẫu cần chăm sóc lại',
    branchId: id('d101'),
    filter: {
      tiers: ['vip', 'loyal'],
      stages: ['dormant'],
      birthMonths: [11],
      tagIdsNone: [id('c501')],
      appointment: { kind: 'completed_between', from: '2026-08-01', to: '2026-10-31' },
    },
  },
  {
    id: id('c202'),
    name: 'Khách mẫu có người phụ trách',
    branchId: null,
    filter: { tagIdsAny: [id('c502')], sale: { kind: 'has_sale' } },
  },
  {
    id: id('c203'),
    name: 'Khách mẫu chọn tay',
    branchId: id('d101'),
    filterVersion: 2,
    filter: {
      stages: ['dormant'],
      includeCustomerIds: [id('c701'), id('c702')],
      excludeCustomerIds: [id('c703')],
    },
  },
].map((item) => ({
  filterVersion: 1,
  ...item,
  status: 'active',
  version: 1,
  createdAt: CREATED_AT,
  updatedAt: AS_OF,
}));

const campaigns = [
  {
    ...campaign('c101', 'auto_paused', 'Tái kết nối khách mẫu'),
    pauseReason: 'error_rate',
    pausedAt: AS_OF,
    recipientCounts: { pending: 40, queued: 0, sent: 42, unknown: 3, failed: 6, skipped: 8 },
  },
  {
    ...campaign('c102', 'running', 'Chăm sóc khách mẫu', true),
    recipientCounts: { pending: 60, queued: 5, sent: 30, unknown: 0, failed: 1, skipped: 4 },
  },
  campaign('c103', 'pending_approval', 'Sinh nhật khách mẫu'),
  campaign('c104', 'draft', 'Ưu đãi khách mẫu', true),
  {
    ...campaign('c105', 'completed', 'Tri ân khách mẫu'),
    completedAt: AS_OF,
    recipientCounts: { pending: 0, queued: 0, sent: 90, unknown: 0, failed: 2, skipped: 8 },
  },
  {
    ...campaign('c106', 'running', 'Chăm sóc sau dịch vụ mẫu'),
    kind: 'event',
    template: null,
    trigger: { type: 'appointment_completed', serviceIds: null, delayMinutes: 1440 },
    steps: [{ delayDays: 0, template: 'Spa mong bạn hài lòng sau buổi chăm sóc vừa qua.' }],
    endsAt: '2027-02-25T16:59:00.000Z',
    segmentBaselineAt: null,
    lastTickAt: AS_OF,
  },
  {
    ...campaign('c107', 'running', 'Chuỗi chào mừng khách mẫu'),
    kind: 'drip',
    template: null,
    trigger: { type: 'new_customer', delayMinutes: 60 },
    steps: [
      { delayDays: 0, template: 'Spa chào mừng bạn đến với hành trình chăm sóc.' },
      { delayDays: 2, template: 'Spa luôn sẵn sàng tư vấn khi bạn cần.' },
    ],
    endsAt: '2027-02-25T16:59:00.000Z',
    segmentBaselineAt: null,
    lastTickAt: AS_OF,
    recipientCounts: { pending: 12, queued: 3, sent: 80, unknown: 0, failed: 1, skipped: 4 },
  },
  {
    ...campaign('c108', 'running', 'Mời khách mẫu quay lại'),
    kind: 'reactivation',
    template: null,
    trigger: { type: 'reactivation', inactiveDays: 60 },
    steps: [{ delayDays: 0, template: 'Spa gửi lời hỏi thăm và mong sớm gặp lại bạn.' }],
    endsAt: '2027-02-25T16:59:00.000Z',
    segmentBaselineAt: null,
    lastTickAt: AS_OF,
  },
];

/** @param {{ pending: number; queued: number; sent: number; unknown: number; failed: number; skipped: number }} counts
 * @param {number} [replied] @param {number} [bookings] @param {number} [bookingsCompleted] */
function reportMetrics(counts, replied = 0, bookings = 0, bookingsCompleted = 0) {
  const { pending, queued, sent, unknown, failed, skipped } = counts;
  return {
    expected: pending + queued + sent + unknown + failed + skipped,
    sent,
    waiting: pending + queued,
    replied,
    repliedRate: sent === 0 ? null : replied / sent,
    unknown: { total: unknown, byCode: unknown ? [{ code: 'sdk_216', count: unknown }] : [] },
    failed: { total: failed, byCode: failed ? [{ code: 'not_connected', count: failed }] : [] },
    skipped: {
      total: skipped,
      byReason: skipped ? [{ code: 'frequency_cap', count: skipped }] : [],
    },
    bookings,
    bookingsCompleted,
  };
}

/** @param {typeof campaigns[number]} item */
function campaignReport(item) {
  const totals = reportMetrics(item.recipientCounts);
  let steps = [{ ...totals, stepNo: 1, customersAtStep: item.kind === 'broadcast' ? null : 0 }];
  if (item.kind === 'drip') {
    Object.assign(totals, reportMetrics(item.recipientCounts, 8, 3, 2));
    totals.skipped.byReason = [
      { code: 'frequency_cap', count: 3 },
      { code: 'no_thread', count: 1 },
    ];
    steps = [
      {
        ...reportMetrics(
          { pending: 12, queued: 0, sent: 60, unknown: 0, failed: 0, skipped: 3 },
          6,
          2,
          1,
        ),
        stepNo: 1,
        customersAtStep: 12,
      },
      {
        ...reportMetrics(
          { pending: 0, queued: 3, sent: 20, unknown: 0, failed: 1, skipped: 1 },
          2,
          1,
          1,
        ),
        stepNo: 2,
        customersAtStep: 3,
        skipped: { total: 1, byReason: [{ code: 'no_thread', count: 1 }] },
      },
    ];
  }
  return {
    campaignId: item.id,
    kind: item.kind,
    timeZone: 'Asia/Ho_Chi_Minh',
    from: null,
    to: null,
    totals,
    steps,
  };
}

const preview = {
  total: 128,
  afterExclusions: 103,
  exclusions: [
    { reason: 'opted_out', count: 6 },
    { reason: 'open_conversation', count: 11 },
    { reason: 'recent_contact', count: 5 },
    { reason: 'no_thread', count: 3 },
  ],
  notEvaluated: ['frequency_cap'],
  sample: ['A', 'B', 'C'].map((letter, index) => ({
    id: id(`c70${index + 1}`),
    name: `Khách mẫu ${letter}`,
    phone: null,
  })),
};

/** @param {unknown} value @returns {Record<string, unknown> | undefined} */
const asRecord = (value) =>
  value !== null && typeof value === 'object'
    ? /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (value))
    : undefined;

/** @param {unknown} body */
function previewFor(body) {
  const payload = asRecord(body);
  let filter = asRecord(payload?.filter);
  if (!filter && payload && typeof payload.segmentId === 'string') {
    const segmentId = payload.segmentId;
    filter = asRecord(segments.find((item) => item.id === segmentId)?.filter);
  }
  const includedAdded = Array.isArray(filter?.includeCustomerIds)
    ? filter.includeCustomerIds.length
    : 0;
  const excludedRemoved = Array.isArray(filter?.excludeCustomerIds)
    ? filter.excludeCustomerIds.length
    : 0;
  return {
    ...preview,
    includedAdded,
    excludedRemoved,
    remaining: preview.total + includedAdded - excludedRemoved,
    afterExclusions: preview.afterExclusions + includedAdded - excludedRemoved,
  };
}

// Branch ids/names copied from seed.ts DEMO_FIXTURE; no dependency on the seed or API.
const accounts = [1, 2].map((n) => ({
  id: id(`c30${n}`),
  branchId: id(`d10${n}`),
  branchName: `Spa Demo - Cơ sở ${n}`,
  displayName: `Zalo mẫu ${n}`,
  sessionState: 'connected',
  statusReason: null,
  statusChangedAt: STARTS_AT,
  lastConnectedAt: STARTS_AT,
  lastEventAt: AS_OF,
  lastProbeAt: AS_OF,
  drops24h: 0,
  unconfirmed: false,
}));
const tags = ['A', 'B'].map((letter, index) => ({
  id: id(`c50${index + 1}`),
  name: `Nhãn mẫu ${letter}`,
  color: index === 0 ? 'rose' : 'sky',
  archived: false,
  updatedAt: AS_OF,
}));

/** @param {string} path @param {string} method @param {unknown} [body] */
export function campaignFixture(path, method, body) {
  const url = new URL(path, 'http://ui-shots.local');
  const pathname = url.pathname;
  if (pathname === '/api/segments/preview' && method === 'POST') {
    return { status: 200, body: previewFor(body) };
  }
  if (pathname === '/api/customers/lookup' && method === 'POST') {
    /** @type {Array<[string, string, string]>} */
    const rows = [
      ['c701', 'A', '09xx xxx 001'],
      ['c702', 'B', '09xx xxx 002'],
      ['c703', 'C', '09xx xxx 003'],
    ];
    return {
      status: 200,
      body: {
        items: rows.map(([suffix, letter, phone]) => ({
          id: id(suffix),
          name: `Khách mẫu ${letter}`,
          phone,
        })),
      },
    };
  }
  if (method !== 'GET') return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
  const notFound = { status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } };
  if (pathname === '/api/segments/preview') return notFound;
  if (pathname === '/api/campaigns') {
    const status = url.searchParams.get('status');
    return {
      status: 200,
      body: {
        items: status === null ? campaigns : campaigns.filter((item) => item.status === status),
        nextCursor: null,
      },
    };
  }
  if (pathname === `/api/campaigns/${CAMPAIGN_FIXTURE_ID}/history`) {
    return { status: 200, body: { items: history } };
  }
  const reportMatch = /^\/api\/campaigns\/([^/]+)\/report$/.exec(pathname);
  if (reportMatch) {
    const item = campaigns.find((item) => item.id === reportMatch[1]);
    return item ? { status: 200, body: campaignReport(item) } : notFound;
  }
  const campaignMatch = /^\/api\/campaigns\/([^/]+)$/.exec(pathname);
  if (campaignMatch) {
    const item = campaigns.find((item) => item.id === campaignMatch[1]);
    return item ? { status: 200, body: item } : notFound;
  }
  if (pathname === '/api/segments') {
    const status = url.searchParams.get('status') ?? 'active';
    return {
      status: 200,
      body: { items: segments.filter((item) => item.status === status), nextCursor: null },
    };
  }
  const segmentMatch = /^\/api\/segments\/([^/]+)$/.exec(pathname);
  if (segmentMatch) {
    const item = segments.find((item) => item.id === segmentMatch[1]);
    return item ? { status: 200, body: item } : notFound;
  }
  if (pathname === '/api/tenant/campaign') {
    return {
      status: 200,
      body: { approvalRequired: true, ...rules, unfriendedLimit: { perHour: 5, perDay: 20 } },
    };
  }
  if (pathname === '/api/channel-accounts/health') {
    return { status: 200, body: { asOf: AS_OF, nextCursor: null, items: accounts } };
  }
  if (pathname === '/api/customer-tags') return { status: 200, body: { items: tags } };
  return notFound;
}
