// Fake signed-in customer-app responses for screenshots only; never imported by product runtime code.
import { createECDH } from 'node:crypto';
import { portalPublicFixture } from './ui-shots-portal-public-fixtures.mjs';

export const PORTAL_ME_FIXTURE_PATTERNS = [
  '**/api/portal/public/**',
  '**/api/portal/me',
  '**/api/portal/me/**',
];

/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;
const A = id('d001');
const B = id('d002');
const C = id('d003');
const D = id('d004');
const E = id('d005');

const VAPID_PUBLIC_KEY = createECDH('prime256v1').generateKeys('base64url');

const proposal = {
  startsAt: '2026-12-14T03:00:00Z',
  endsAt: '2026-12-14T04:00:00Z',
  expiresAt: '2026-12-13T03:00:00Z',
};
/** @type {Record<'upcoming' | 'history', unknown[]>} */
const lists = {
  upcoming: [
    item(A, 'pending', 'Dịch vụ mẫu A', '2026-12-10T07:30:00Z', null),
    item(B, 'proposed', 'Dịch vụ mẫu B', '2026-12-12T02:00:00Z', proposal),
    item(C, 'confirmed', 'Dịch vụ mẫu C', '2026-12-15T08:00:00Z', null),
  ],
  history: [
    item(D, 'completed', 'Dịch vụ mẫu A', '2026-11-20T04:00:00Z', null),
    item(E, 'cancelled', 'Dịch vụ mẫu B', '2026-11-05T04:00:00Z', null),
  ],
};

/** @param {string} itemId @param {string} status @param {string} serviceName @param {string} startsAt @param {unknown} prop */
function item(itemId, status, serviceName, startsAt, prop) {
  const end = new Date(Date.parse(startsAt) + 3600_000).toISOString().replace('.000Z', 'Z');
  return {
    id: itemId,
    status,
    serviceName,
    branchName: 'Cơ sở mẫu 1',
    startsAt,
    endsAt: end,
    proposal: prop,
    version: 1,
  };
}

/**
 * @param {'guest' | 'book' | 'taken' | 'empty' | 'account'} variant
 * @param {string} path
 * @param {string} method
 * @param {unknown} [body]
 * @returns {{status: number, body: unknown}}
 */
export function portalMeFixture(variant, path, method, body) {
  const pathname = new URL(path, 'http://ui-shots.local').pathname;
  if (pathname.startsWith('/api/portal/public/')) {
    return portalPublicFixture('brandA', path, method);
  }
  if (variant === 'guest') {
    return { status: 401, body: { code: 'PORTAL_SESSION_INVALID' } };
  }
  if (variant === 'account') {
    if (pathname === '/api/portal/me' && method === 'GET') {
      return {
        status: 200,
        body: {
          account: { phoneMasked: '09xx xxx 123', termsVersion: 'v1' },
          customer: { displayName: 'Khách mẫu' },
        },
      };
    }
    if (pathname === '/api/portal/me/push-subscriptions' && method === 'GET') {
      return { status: 200, body: { subscribed: false, vapidPublicKey: VAPID_PUBLIC_KEY } };
    }
    return { status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } };
  }
  const query = new URL(path, 'http://ui-shots.local').searchParams;
  if (pathname === '/api/portal/me' && method === 'GET') {
    return {
      status: 200,
      body: {
        account: { phoneMasked: '09xx xxx 123', termsVersion: 'v1' },
        customer: { displayName: 'Khách mẫu' },
      },
    };
  }
  if (pathname === '/api/portal/me/holds' && method === 'POST') {
    const startsAt = /** @type {{startsAt?: string} | undefined} */ (body)?.startsAt;
    const start = startsAt ?? '2026-12-10T07:30:00Z';
    return {
      status: 200,
      body: {
        holdId: id('e001'),
        startsAt: start,
        endsAt: new Date(Date.parse(start) + 3600_000).toISOString().replace('.000Z', 'Z'),
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString().replace('.000Z', 'Z'),
      },
    };
  }
  if (pathname === '/api/portal/me/appointments' && method === 'POST') {
    if (variant === 'taken') return { status: 409, body: { code: 'SLOT_TAKEN' } };
    return { status: 201, body: lists.upcoming[0] };
  }
  if (pathname === '/api/portal/me/appointments' && method === 'GET') {
    if (variant === 'empty') return { status: 200, body: { items: [], nextCursor: null } };
    const tab = query.get('tab') === 'history' ? 'history' : 'upcoming';
    return { status: 200, body: { items: lists[tab], nextCursor: null } };
  }
  if (/^\/api\/portal\/me\/appointments\/[^/]+\/accept-proposal$/.test(pathname)) {
    return {
      status: 200,
      body: { startsAt: proposal.startsAt, status: 'confirmed', version: 2 },
    };
  }
  return { status: 404, body: { code: 'NOT_FOUND' } };
}
