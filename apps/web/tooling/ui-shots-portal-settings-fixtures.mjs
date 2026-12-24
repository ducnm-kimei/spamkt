// Fake customer-app settings responses for screenshots only; never imported by product runtime code.
export const PORTAL_SETTINGS_FIXTURE_PATTERNS = [
  '**/api/portal-settings**',
  '**/api/channel-accounts**',
];

/** @param {number} n */
const id = (n) => `0199f000-0000-7000-8000-00000000f${String(n).padStart(3, '0')}`;
const PHONE = '+842800000000';
const SENDER_ID = id(1);

const baseSettings = {
  version: 3,
  enabled: true,
  displayName: 'Spa Mẫu A',
  intro: 'Chăm sóc da và thư giãn trọn vẹn.',
  primaryColor: '#b6457f',
  showPrices: true,
  senderChannelAccountId: SENDER_ID,
  visitReminderText: 'Hẹn gặp bạn tại spa nhé.',
  consentTextVersion: 'v1',
  termsVersion: 'v1',
  clinicalDefaultPhotosVisible: false,
  clinicalDefaultNotesVisible: false,
  logoUrl: null,
  coverUrl: null,
};
/**
 * @param {number} n
 * @param {string} name
 * @param {boolean} published
 */
const branch = (n, name, published) => ({
  branchId: id(10 + n),
  name,
  version: 1,
  published,
  publicPhoneE164: published ? PHONE : null,
  zaloUrl: published ? 'https://zalo.me/spamau' : null,
  sortOrder: n,
});
/**
 * @param {number} n
 * @param {string} name
 * @param {string} category
 * @param {boolean} published
 */
const service = (n, name, category, published) => ({
  serviceId: id(20 + n),
  name,
  category,
  version: 1,
  published,
  publicDescription: published ? 'Liệu trình thư giãn 60 phút.' : null,
  sortOrder: n,
});

const views = {
  brandA: {
    settings: baseSettings,
    branches: [branch(1, 'Cơ sở Quận 1', true), branch(2, 'Cơ sở Quận 3', false)],
    services: [
      service(1, 'Chăm sóc da mặt', 'Da mặt', true),
      service(2, 'Massage thư giãn', 'Body', false),
    ],
    packages: [],
    products: [],
    warnings: [],
  },
  brandB: {
    settings: {
      ...baseSettings,
      displayName: 'Spa Mẫu B',
      primaryColor: '#1f6f5c',
      showPrices: false,
    },
    branches: [branch(1, 'Cơ sở Thủ Đức', true)],
    services: [
      service(1, 'Gội đầu dưỡng sinh', 'Tóc', true),
      service(2, 'Tắm trắng', 'Body', true),
    ],
    packages: [],
    products: [],
    warnings: ['PRIMARY_COLOR_DARKENED'],
  },
  empty: {
    settings: {
      ...baseSettings,
      version: 0,
      enabled: false,
      displayName: 'Spa Mẫu',
      intro: null,
      senderChannelAccountId: null,
      visitReminderText: null,
      consentTextVersion: null,
      termsVersion: null,
    },
    branches: [branch(1, 'Cơ sở Quận 1', false)],
    services: [],
    packages: [],
    products: [],
    warnings: [],
  },
};

const account = {
  id: SENDER_ID,
  branchId: id(11),
  createdAt: '2026-11-01T02:00:00.000Z',
  desiredState: 'running',
  displayName: 'Zalo mẫu',
  kind: 'zalo_personal',
  lastConnectedAt: '2026-12-01T02:00:00.000Z',
  sessionState: 'connected',
  statusChangedAt: '2026-12-01T02:00:00.000Z',
  statusReason: null,
};

/**
 * @param {'brandA' | 'brandB' | 'empty' | 'error'} variant
 * @param {string} path
 * @param {string} method
 * @returns {{status: number, body: unknown}}
 */
export function portalSettingsFixture(variant, path, method) {
  const pathname = path.split('?')[0] ?? '';
  const known =
    pathname === '/api/portal-settings' ||
    pathname.startsWith('/api/portal-settings/') ||
    pathname === '/api/channel-accounts';
  if (!known) return { status: 404, body: { message: 'Not found' } };
  if (method !== 'GET') return { status: 409, body: { message: 'Fixture is read-only' } };
  if (variant === 'error') return { status: 500, body: { message: 'Fixture error' } };
  if (pathname === '/api/channel-accounts') {
    return {
      status: 200,
      body: { items: variant === 'empty' ? [] : [account], nextCursor: null },
    };
  }
  if (pathname !== '/api/portal-settings') return { status: 404, body: { message: 'Not found' } };
  return { status: 200, body: views[variant] };
}
