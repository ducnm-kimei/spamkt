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
export const PORTAL_ME_PACKAGE_ID = id('d101');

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
    closedReason: null,
  };
}

/** @param {string} pid @param {string} title @param {string} displayStatus @param {number} used @param {number} total @param {string | null} expiresOn @param {string | null} nextSessionAt @param {unknown[]} items */
function pack(pid, title, displayStatus, used, total, expiresOn, nextSessionAt, items) {
  return {
    id: pid,
    title,
    displayStatus,
    branchName: 'Cơ sở mẫu 1',
    expiresOn,
    daysLeft: null,
    nextSessionAt,
    totalSessions: total,
    usedSessions: used,
    remainingSessions: total - used,
    items,
  };
}

/** @param {string} iid @param {string} serviceName @param {number} used @param {number} total */
function pkgItem(iid, serviceName, used, total) {
  return { id: iid, serviceName, sessionsIncluded: total, used, remaining: total - used };
}

const packages = [
  pack(
    id('d101'),
    'Trị nám Melasma 10 buổi',
    'active',
    6,
    10,
    '2027-03-31',
    '2026-12-20T07:30:00Z',
    [pkgItem(id('d111'), 'Chăm sóc da', 4, 6), pkgItem(id('d112'), 'Điều trị nám', 2, 4)],
  ),
  pack(id('d102'), 'Trẻ hóa HIFU 5 buổi', 'near_empty', 4, 5, null, null, [
    pkgItem(id('d121'), 'HIFU', 4, 5),
  ]),
  pack(id('d103'), 'Gội đầu dưỡng sinh 3 buổi', 'completed', 3, 3, null, null, [
    pkgItem(id('d131'), 'Gội đầu dưỡng sinh', 3, 3),
  ]),
  pack(id('d104'), 'Triệt lông 6 buổi', 'expired', 2, 6, '2026-11-30', null, [
    pkgItem(id('d141'), 'Triệt lông', 2, 6),
  ]),
];

/** Six done sessions (4 + 2), newest first, mixing automatic and manual deductions. */
const packageSessions = [
  ['d201', '2026-12-16T03:00:00Z', 'Chăm sóc da', 'auto'],
  ['d202', '2026-12-09T03:00:00Z', 'Điều trị nám', 'manual'],
  ['d203', '2026-12-02T03:00:00Z', 'Chăm sóc da', 'auto'],
  ['d204', '2026-11-25T03:00:00Z', 'Chăm sóc da', 'auto'],
  ['d205', '2026-11-18T03:00:00Z', 'Điều trị nám', 'auto'],
  ['d206', '2026-11-11T03:00:00Z', 'Chăm sóc da', 'manual'],
].map(([sid, at, serviceName, source]) => ({ id: id(String(sid)), at, serviceName, source }));

/**
 * @param {string} variant
 * @param {string} pathname
 * @returns {{status: number, body: unknown} | null}
 */
function packagesFixture(variant, pathname) {
  if (pathname === '/api/portal/me/packages') {
    if (variant === 'treatmentsError') return { status: 500, body: { code: 'UI_SHOTS_ERROR' } };
    if (variant === 'treatmentsEmpty') {
      return {
        status: 200,
        body: {
          summary: { activeCount: 0, usedSessions: 0, totalSessions: 0 },
          items: [],
          nextCursor: null,
        },
      };
    }
    return {
      status: 200,
      body: {
        summary: { activeCount: 2, usedSessions: 10, totalSessions: 15 },
        items: packages,
        nextCursor: null,
      },
    };
  }
  const detail = new RegExp(`^/api/portal/me/packages/${PORTAL_ME_PACKAGE_ID}(/sessions)?$`).exec(
    pathname,
  );
  if (detail === null || !['treatments', 'clinicalLocked', 'clinical'].includes(variant))
    return null;
  if (detail[1] !== undefined) {
    return { status: 200, body: { items: packageSessions, nextCursor: null } };
  }
  return {
    status: 200,
    body: {
      ...packages[0],
      upcoming: [
        {
          id: id('d301'),
          startsAt: '2026-12-20T07:30:00Z',
          serviceName: 'Điều trị nám',
          branchName: 'Cơ sở mẫu 1',
        },
      ],
      reminderText: 'Vui lòng đến trước giờ hẹn 10 phút và không trang điểm.',
    },
  };
}

const SVG_PHOTO =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='240' height='300'%3E%3Crect width='240' height='300' fill='%23f1dbe7'/%3E%3C/svg%3E";

/**
 * Consent and clinical-view responses of the S13-06 screens.
 * @param {string} variant
 * @param {string} pathname
 * @param {string} method
 * @returns {{status: number, body: unknown} | null}
 */
function clinicalFixture(variant, pathname, method) {
  if (method !== 'GET') return null;
  if (pathname === '/api/portal/me/consents') {
    if (variant === 'consent' || variant === 'clinicalLocked') {
      return {
        status: 200,
        body: {
          portalClinicalView: null,
          clinicalDataGranted: true,
          clinicalViewAllowed: false,
          currentTextVersion: 'v2',
        },
      };
    }
    if (variant === 'clinical' || variant === 'account') {
      return {
        status: 200,
        body: {
          portalClinicalView: {
            status: 'granted',
            textVersion: 'v2',
            recordedAt: '2026-12-01T03:00:00Z',
          },
          clinicalDataGranted: true,
          clinicalViewAllowed: true,
          currentTextVersion: 'v2',
        },
      };
    }
    return null;
  }
  if (pathname !== `/api/portal/me/packages/${PORTAL_ME_PACKAGE_ID}/clinical`) return null;
  if (variant === 'clinicalLocked') return { status: 403, body: { code: 'CONSENT_REQUIRED' } };
  if (variant !== 'clinical') return null;
  return {
    status: 200,
    body: {
      packageId: PORTAL_ME_PACKAGE_ID,
      profile: {
        skinCondition: 'Da khô, nhạy cảm nhẹ',
        allergies: 'Không',
        contraindications: 'Tránh tẩy da chết mạnh',
        updatedAt: '2026-12-01T03:00:00Z',
      },
      sessions: [
        {
          appointmentId: id('d201'),
          startsAt: '2026-12-16T03:00:00Z',
          metrics: { skinScore: 78, pigmentLevel: 'medium' },
          notes: [
            {
              id: id('d401'),
              kind: 'session_note',
              body: 'Da đáp ứng tốt, giữ chu kỳ 7 ngày.',
              createdAt: '2026-12-16T04:00:00Z',
            },
          ],
          photos: [
            {
              id: id('d501'),
              kind: 'before',
              takenOn: '2026-12-16',
              createdAt: '2026-12-16T03:10:00Z',
              url: SVG_PHOTO,
              expiresAt: '2099-01-01T00:00:00Z',
            },
            {
              id: id('d502'),
              kind: 'after',
              takenOn: '2026-12-16',
              createdAt: '2026-12-16T04:00:00Z',
              url: SVG_PHOTO,
              expiresAt: '2099-01-01T00:00:00Z',
            },
          ],
        },
        {
          appointmentId: id('d202'),
          startsAt: '2026-12-09T03:00:00Z',
          metrics: { skinScore: 70, pigmentLevel: 'high' },
          notes: [],
          photos: [],
        },
      ],
    },
  };
}

/**
 * @param {'guest' | 'book' | 'taken' | 'empty' | 'account' | 'treatments' | 'treatmentsEmpty' | 'treatmentsError' | 'consent' | 'clinicalLocked' | 'clinical' | 'home' | 'homePhase2' | 'accountPhase2'} variant
 * @param {string} path
 * @param {string} method
 * @param {unknown} [body]
 * @returns {{status: number, body: unknown}}
 */
export function portalMeFixture(variant, path, method, body) {
  const pathname = new URL(path, 'http://ui-shots.local').pathname;
  if (pathname.startsWith('/api/portal/public/')) {
    const phase2 = variant === 'homePhase2' || variant === 'accountPhase2';
    return portalPublicFixture(phase2 ? 'brandAPhase2' : 'brandA', path, method);
  }
  const kind =
    variant === 'accountPhase2' ? 'account' : variant === 'homePhase2' ? 'home' : variant;
  if (variant === 'guest') {
    return { status: 401, body: { code: 'PORTAL_SESSION_INVALID' } };
  }
  if (kind === 'account') {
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
    const found = clinicalFixture(kind, pathname, method);
    if (found !== null) return found;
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
  if (variant === 'homePhase2' && method === 'GET') {
    if (pathname === '/api/portal/me/treatment-history') {
      return {
        status: 200,
        body: {
          items: [
            {
              id: id('d441'),
              kind: 'package',
              name: 'Trị nám Melasma 10 buổi',
              branchName: 'Cơ sở Quận 1',
              at: '2026-12-12T03:00:00.000000Z',
              priceVnd: 9000000,
              status: 'active',
              packageId: PORTAL_ME_PACKAGE_ID,
            },
            {
              id: id('d442'),
              kind: 'appointment',
              name: 'Chăm sóc da cơ bản',
              branchName: 'Cơ sở Quận 1',
              at: '2026-11-20T04:00:00.000000Z',
              priceVnd: null,
              status: 'completed',
              packageId: null,
            },
          ],
          nextCursor: null,
          totalSpentVnd: 350000,
          creditAvailableVnd: 100000,
          cashCreditVnd: 60000,
          grantCreditVnd: 40000,
        },
      };
    }
    if (pathname === '/api/portal/me/orders') {
      const orderItems = [
        { kind: 'service', name: 'Chăm sóc da cơ bản', quantity: 1 },
        { kind: 'package', name: 'Gói 5 buổi gội đầu', quantity: 1 },
      ];
      const linkedPayments = [
        {
          id: id('d431'),
          orderId: id('d401'),
          branchName: 'Cơ sở Quận 1',
          method: 'cash',
          amountVnd: 100000,
          kind: 'reversal',
          createdAt: '2026-12-17T04:00:00.000000Z',
          reversed: false,
          orderItems,
        },
        {
          id: id('d432'),
          orderId: id('d401'),
          branchName: 'Cơ sở Quận 1',
          method: 'cash',
          amountVnd: 100000,
          kind: 'payment',
          createdAt: '2026-12-16T18:30:00.000000Z',
          reversed: true,
          orderItems,
        },
        {
          id: id('d433'),
          orderId: id('d401'),
          branchName: 'Cơ sở Quận 1',
          method: 'card',
          amountVnd: 250000,
          kind: 'payment',
          createdAt: '2026-12-16T18:00:00.000000Z',
          reversed: false,
          orderItems,
        },
      ];
      return {
        status: 200,
        body: {
          items: [
            {
              id: id('d401'),
              branchName: 'Cơ sở Quận 1',
              status: 'active',
              createdAt: '2026-12-16T18:00:00.000000Z',
              totalVnd: 350000,
              paidVnd: 250000,
              remainingVnd: 100000,
              payments: linkedPayments,
              items: [
                {
                  id: id('d411'),
                  kind: 'service',
                  name: 'Chăm sóc da cơ bản',
                  unitPriceVnd: 200000,
                  quantity: 1,
                },
                {
                  id: id('d412'),
                  kind: 'package',
                  name: 'Gói 5 buổi gội đầu',
                  unitPriceVnd: 150000,
                  quantity: 1,
                },
              ],
            },
            {
              id: id('d402'),
              branchName: 'Cơ sở Quận 1',
              status: 'cancelled',
              createdAt: '2026-12-10T03:00:00.000000Z',
              totalVnd: 90000,
              paidVnd: 0,
              remainingVnd: 0,
              payments: [],
              items: [
                {
                  id: id('d421'),
                  kind: 'service',
                  name: 'Massage cổ vai',
                  unitPriceVnd: 90000,
                  quantity: 1,
                },
              ],
            },
          ],
          nextCursor: null,
          totalSpentVnd: 350000,
          creditAvailableVnd: 100000,
          cashCreditVnd: 60000,
          grantCreditVnd: 40000,
        },
      };
    }
    if (pathname === '/api/portal/me/payments') {
      const orderItems = [
        { kind: 'service', name: 'Chăm sóc da cơ bản', quantity: 1 },
        { kind: 'package', name: 'Gói 5 buổi gội đầu', quantity: 1 },
      ];
      const base = {
        orderId: id('d401'),
        branchName: 'Cơ sở Quận 1',
        method: 'cash',
        orderItems,
      };
      return {
        status: 200,
        body: {
          items: [
            {
              ...base,
              id: id('d431'),
              amountVnd: 100000,
              kind: 'reversal',
              createdAt: '2026-12-17T04:00:00.000000Z',
              reversed: false,
            },
            {
              ...base,
              id: id('d432'),
              amountVnd: 100000,
              kind: 'payment',
              createdAt: '2026-12-16T18:30:00.000000Z',
              reversed: true,
            },
            {
              ...base,
              id: id('d433'),
              method: 'card',
              amountVnd: 250000,
              kind: 'payment',
              createdAt: '2026-12-16T18:00:00.000000Z',
              reversed: false,
            },
          ],
          nextCursor: null,
        },
      };
    }
  }
  if (method === 'GET') {
    const found = clinicalFixture(kind, pathname, method);
    if (found !== null) return found;
  }
  if (
    method === 'GET' &&
    (kind.startsWith('treatments') ||
      kind === 'clinicalLocked' ||
      kind === 'clinical' ||
      kind === 'home')
  ) {
    const found = packagesFixture(kind, pathname);
    if (found !== null) return found;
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
    if (kind === 'taken') return { status: 409, body: { code: 'SLOT_TAKEN' } };
    return { status: 201, body: lists.upcoming[0] };
  }
  if (pathname === '/api/portal/me/appointments' && method === 'GET') {
    if (kind === 'empty') return { status: 200, body: { items: [], nextCursor: null } };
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
