// Fake staff and role detail responses for screenshots only; never imported by product runtime code.
/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;

export const STAFF_FIXTURE_ID = id('e201');
export const ROLE_FIXTURE_ID = id('e301');
// Lists (`/api/users?…`, `/api/roles?…`) are not matched: they use the real seeded stack.
export const STAFF_FIXTURE_PATTERNS = [
  '**/api/users/*',
  '**/api/users/*/sessions',
  '**/api/roles/*',
];

const STAMP = '2026-10-01T02:00:00.000Z';
/** @type {import('@spamkt/shared').Staff} */
const staff = {
  id: STAFF_FIXTURE_ID,
  fullName: 'Nhân viên mẫu',
  phone: null,
  email: 'nhan-vien-mau@example.test',
  status: 'active',
  lastLoginAt: '2026-11-03T02:00:00.000Z',
  createdAt: STAMP,
  memberships: [
    {
      branch: { id: id('e211'), name: 'Cơ sở mẫu 1' },
      role: { id: id('e302'), name: 'Kỹ thuật viên', systemKey: 'technician' },
    },
  ],
  hasHiddenMemberships: false,
};
/** @type {import('@spamkt/shared').Role} */
const role = {
  id: ROLE_FIXTURE_ID,
  name: 'Lễ tân mẫu',
  isSystem: false,
  systemKey: null,
  basedOnRoleId: null,
  version: 1,
  createdAt: STAMP,
  updatedAt: STAMP,
  grants: [
    { permission: 'chat.view', scope: 'branch' },
    { permission: 'chat.send', scope: 'branch' },
  ],
};

/**
 * @param {string} path
 * @param {string} method
 * @returns {{status: number, body: unknown}}
 */
export function staffFixture(path, method) {
  if (method !== 'GET') return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
  const { pathname } = new URL(path, 'http://ui-shots.local');
  if (pathname === `/api/users/${STAFF_FIXTURE_ID}`) return { status: 200, body: staff };
  if (pathname === `/api/users/${STAFF_FIXTURE_ID}/sessions`) {
    return { status: 200, body: { items: [], nextCursor: null } };
  }
  if (pathname === `/api/roles/${ROLE_FIXTURE_ID}`) return { status: 200, body: role };
  return { status: 404, body: { code: 'NOT_FOUND' } };
}
