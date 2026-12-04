// Fake booking-settings responses for screenshots only; never imported by product runtime code.
import { appointmentsFixture } from './ui-shots-appointments-fixtures.mjs';

export const SETTINGS_FIXTURE_PATTERNS = [
  '**/api/tenant/booking',
  '**/api/branches/*/booking-settings',
  '**/api/branches/*/staff-skills',
  '**/api/services**',
  '**/api/branches/*/services',
  '**/api/branches/*/resources',
  '**/api/inventory/**',
];

/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;

const tenantBooking = {
  consentTextVersion: 'v1',
  messageTemplates: {
    confirmed: { isDefault: true, text: 'Lịch hẹn của bạn đã được xác nhận.' },
    proposed: { isDefault: true, text: 'Spa xin đề xuất thời gian khác cho lịch hẹn.' },
    received: { isDefault: true, text: 'Spa đã nhận yêu cầu đặt lịch của bạn.' },
    rejected: { isDefault: false, text: 'Rất tiếc, spa chưa thể nhận lịch hẹn này.' },
  },
  publicEnabled: true,
};

/** @param {string} branchId */
function branchBookingSettings(branchId) {
  return {
    branchId,
    closures: [{ date: '2026-12-24', reason: 'Nghỉ lễ mẫu' }],
    maxAdvanceDays: 30,
    minLeadMinutes: 60,
    openingHours: [1, 2, 3, 4, 5, 6].map((weekday) => ({
      weekday,
      opensAt: '08:00',
      closesAt: '20:00',
    })),
    slotStepMinutes: 30,
    version: 1,
  };
}

const services = [
  {
    id: id('c511'),
    name: 'Chăm sóc da cơ bản',
    category: 'Chăm sóc da',
    description: 'Liệu trình chăm sóc da mẫu.',
    durationMinutes: 60,
    cleanupMinutes: 15,
    priceVnd: 350000,
    requiresDoctor: false,
    resourceKind: 'room',
    sortOrder: 1,
    status: 'active',
    version: 1,
    updatedAt: '2026-11-01T00:00:00.000Z',
  },
  {
    id: id('c512'),
    name: 'Tư vấn da chuyên sâu',
    category: 'Tư vấn',
    description: null,
    durationMinutes: 45,
    cleanupMinutes: 10,
    priceVnd: null,
    requiresDoctor: true,
    resourceKind: 'room',
    sortOrder: 2,
    status: 'active',
    version: 1,
    updatedAt: '2026-11-01T00:00:00.000Z',
  },
  {
    id: id('c513'),
    name: 'Massage thư giãn',
    category: 'Chăm sóc cơ thể',
    description: null,
    durationMinutes: 60,
    cleanupMinutes: 10,
    priceVnd: 500000,
    requiresDoctor: false,
    resourceKind: 'bed',
    sortOrder: 3,
    status: 'active',
    version: 1,
    updatedAt: '2026-11-01T00:00:00.000Z',
  },
  {
    id: id('c514'),
    name: 'Chăm sóc da nâng cao',
    category: 'Chăm sóc da',
    description: null,
    durationMinutes: 90,
    cleanupMinutes: 15,
    priceVnd: null,
    requiresDoctor: false,
    resourceKind: 'room',
    sortOrder: 4,
    status: 'archived',
    version: 1,
    updatedAt: '2026-11-01T00:00:00.000Z',
  },
];

// The skills panel looks up these IDs in the delegated branch services list.
const staffSkills = [
  {
    userId: id('c521'),
    displayName: 'Kỹ thuật viên Lan mẫu',
    isDoctor: false,
    status: 'active',
    serviceIds: [id('a551')],
  },
  {
    userId: id('c522'),
    displayName: 'Kỹ thuật viên Mai mẫu',
    isDoctor: false,
    status: 'active',
    serviceIds: [id('a551')],
  },
  {
    userId: id('c523'),
    displayName: 'Bác sỹ Minh mẫu',
    isDoctor: true,
    status: 'active',
    serviceIds: [id('a552')],
  },
];

/** @param {string} path @param {string} method */
export function settingsFixture(path, method) {
  const url = new URL(path, 'http://ui-shots.local');
  const branchMatch =
    /^\/api\/branches\/([^/]+)\/(booking-settings|staff-skills|services|resources)$/.exec(
      url.pathname,
    );

  if (branchMatch?.[2] === 'services' || branchMatch?.[2] === 'resources') {
    return appointmentsFixture(path, method);
  }
  if (method === 'GET') {
    if (url.pathname === '/api/inventory/warehouses') {
      return { status: 200, body: { items: [], nextCursor: null } };
    }
    if (url.pathname === '/api/inventory/services') {
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
      const cursor = url.searchParams.get('cursor') ?? '';
      const limit = Math.min(50, Number(url.searchParams.get('limit') ?? 50));
      const found = services.filter(
        (service) => service.name.toLowerCase().includes(q) && service.id > cursor,
      );
      const items = found.slice(0, limit).map(({ id, name, status }) => ({ id, name, status }));
      return {
        status: 200,
        body: { items, nextCursor: found.length > limit ? (items.at(-1)?.id ?? null) : null },
      };
    }
    const norms = /^\/api\/inventory\/services\/([^/]+)\/norms$/.exec(url.pathname);
    if (norms && services.some((service) => service.id === norms[1])) {
      return {
        status: 200,
        body: {
          serviceId: norms[1],
          version: 1,
          lines: [
            {
              productId: id('c541'),
              productCode: 'VT-001',
              productName: 'Serum phục hồi',
              productStatus: 'active',
              baseUnit: 'ml',
              quantity: '5.000',
            },
          ],
        },
      };
    }
  }
  if (method !== 'GET') return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };

  if (url.pathname === '/api/tenant/booking') return { status: 200, body: tenantBooking };
  if (branchMatch?.[1] && branchMatch[2] === 'booking-settings') {
    return { status: 200, body: branchBookingSettings(branchMatch[1]) };
  }
  if (branchMatch?.[2] === 'staff-skills') {
    return { status: 200, body: { items: staffSkills } };
  }
  if (url.pathname === '/api/services') return { status: 200, body: { items: services } };
  return { status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } };
}
