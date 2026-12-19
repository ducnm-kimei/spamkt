// Fake platform channel health responses for screenshots only; never imported by product runtime code.
export const PLATFORM_FIXTURE_TENANT_ID = '0199f000-0000-7000-8000-00000000e101';
export const PLATFORM_FIXTURE_PATTERNS = ['**/api/platform/**'];

const AS_OF = '2026-11-26T02:42:00.000Z';
const zero = {
  qr_required: 0,
  connecting: 0,
  connected: 0,
  disconnected: 0,
  taken_over: 0,
  blocked: 0,
};
/** @type {import('@spamkt/shared').PlatformChannelHealthTenantDetail['tenant']} */
const tenantA = {
  id: PLATFORM_FIXTURE_TENANT_ID,
  name: 'Spa Mẫu A',
  slug: 'spa-mau-a',
  status: 'active',
};
/** @type {import('@spamkt/shared').PlatformChannelHealthTenantDetail['tenant']} */
const tenantB = {
  id: '0199f000-0000-7000-8000-00000000e102',
  name: 'Spa Mẫu B',
  slug: 'spa-mau-b',
  status: 'active',
};

/**
 * @param {string} suffix
 * @param {Partial<import('@spamkt/shared').PlatformChannelHealthAccount>} [extra]
 * @returns {import('@spamkt/shared').PlatformChannelHealthAccount}
 */
const account = (suffix, extra = {}) => ({
  channelAccountId: `0199f000-0000-7000-8000-00000000${suffix}`,
  kind: 'zalo_personal',
  sessionState: 'connected',
  statusReason: null,
  closeCode: null,
  statusChangedAt: '2026-11-26T00:12:00.000Z',
  lastEventAt: '2026-11-26T02:41:00.000Z',
  lastProbeAt: '2026-11-26T02:41:00.000Z',
  unconfirmed: false,
  drops24h: 0,
  ...extra,
});

/** @type {import('@spamkt/shared').PlatformChannelHealthTenantDetail} */
const detailA = {
  asOf: AS_OF,
  tenant: tenantA,
  items: [
    account('ca01'),
    account('ca02', {
      sessionState: 'taken_over',
      statusReason: 'taken_over',
      closeCode: 3000,
      statusChangedAt: '2026-11-26T01:55:00.000Z',
      lastEventAt: '2026-11-26T01:55:00.000Z',
      lastProbeAt: '2026-11-26T01:54:00.000Z',
      drops24h: 2,
    }),
    account('ca03', {
      sessionState: 'blocked',
      statusReason: 'credentials_invalid',
      statusChangedAt: '2026-11-26T02:10:00.000Z',
      lastEventAt: '2026-11-26T02:10:00.000Z',
      lastProbeAt: '2026-11-26T02:09:00.000Z',
      drops24h: 1,
    }),
  ],
  nextCursor: null,
};
/** @type {import('@spamkt/shared').PlatformChannelHealthTenantDetail} */
const detailB = {
  asOf: AS_OF,
  tenant: tenantB,
  items: [account('ca04')],
  nextCursor: null,
};
/** @type {import('@spamkt/shared').PlatformChannelHealthList} */
const list = {
  asOf: AS_OF,
  overview: {
    total: 4,
    byState: { ...zero, connected: 2, taken_over: 1, blocked: 1 },
    drops24h: 3,
    unconfirmed: 0,
  },
  items: [
    {
      tenantId: tenantA.id,
      name: tenantA.name,
      slug: tenantA.slug,
      status: tenantA.status,
      accounts: 3,
      byState: { ...zero, connected: 1, taken_over: 1, blocked: 1 },
      unconfirmed: 0,
      drops24h: 3,
      lastEventNewest: '2026-11-26T02:41:00.000Z',
      lastEventOldest: '2026-11-26T01:55:00.000Z',
    },
    {
      tenantId: tenantB.id,
      name: tenantB.name,
      slug: tenantB.slug,
      status: tenantB.status,
      accounts: 1,
      byState: { ...zero, connected: 1 },
      unconfirmed: 0,
      drops24h: 0,
      lastEventNewest: '2026-11-26T02:41:00.000Z',
      lastEventOldest: '2026-11-26T02:41:00.000Z',
    },
  ],
  nextCursor: null,
};

const pid = (/** @type {string} */ suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;
const CREATED = '2026-10-01T02:00:00.000Z';
/** @type {import('@spamkt/shared').PlatformTenantSummary} */
const summaryA = {
  id: tenantA.id,
  slug: tenantA.slug,
  name: tenantA.name,
  status: tenantA.status,
  defaultHostname: 'spa-mau-a.spa.localhost',
  subscription: {
    planId: pid('e401'),
    planCode: 'basic',
    branchQuota: 3,
    userQuota: 10,
    usedBranches: 2,
    usedUsers: 6,
  },
  createdAt: CREATED,
};
/** @type {import('@spamkt/shared').PlatformTenantSummary} */
const summaryB = {
  id: tenantB.id,
  slug: tenantB.slug,
  name: tenantB.name,
  status: 'suspended',
  defaultHostname: null,
  subscription: null,
  createdAt: CREATED,
};
/** @type {import('@spamkt/shared').PlatformTenantDetail} */
const tenantDetailA = {
  ...summaryA,
  domains: [
    { id: pid('e411'), hostname: 'spa-mau-a.spa.localhost', isDefault: true, createdAt: CREATED },
  ],
  warnings: [],
};
/** @type {import('@spamkt/shared').PlatformPlanListResponse} */
const plans = {
  items: [
    {
      id: pid('e401'),
      code: 'basic',
      name: 'Cơ bản',
      branchQuota: 3,
      userQuota: 10,
      priceNote: null,
      active: true,
    },
    {
      id: pid('e402'),
      code: 'pro',
      name: 'Nâng cao',
      branchQuota: 10,
      userQuota: 50,
      priceNote: null,
      active: true,
    },
  ],
};

/**
 * @param {string} path
 * @param {string} method
 * @returns {{status: 200, body: unknown} | undefined}
 */
export function platformFixture(path, method) {
  const url = new URL(path, 'http://ui-shots.local');
  if (method === 'POST' && url.pathname === '/api/platform/auth/refresh') {
    return { status: 200, body: { accessToken: 'ui-shots-fake-token' } };
  }
  if (method !== 'GET') return undefined;
  if (url.pathname === '/api/platform/channel-health') return { status: 200, body: list };
  if (url.pathname === `/api/platform/channel-health/tenants/${tenantA.id}`) {
    return { status: 200, body: detailA };
  }
  if (url.pathname === `/api/platform/channel-health/tenants/${tenantB.id}`) {
    return { status: 200, body: detailB };
  }
  if (url.pathname === '/api/platform/tenants') {
    return { status: 200, body: { items: [summaryA, summaryB], nextCursor: null } };
  }
  if (url.pathname === `/api/platform/tenants/${tenantA.id}`) {
    return { status: 200, body: tenantDetailA };
  }
  if (url.pathname === '/api/platform/plans') return { status: 200, body: plans };
  return undefined;
}
