// Fake public customer-app responses for screenshots only; never imported by product runtime code.
/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;
export const PORTAL_PUBLIC_FIXTURE_PATTERNS = ['**/api/portal/public/**'];
export const PORTAL_FIXTURE_BRANCH_ID = id('c001');
export const PORTAL_FIXTURE_SERVICE_ID = id('c101');
export const PORTAL_FIXTURE_PACKAGE_ID = id('c301');

/** @param {string} fill @param {string} label */
const svg = (fill, label) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="${fill}"/><text x="320" y="190" font-size="40" text-anchor="middle" fill="#ffffff">${label}</text></svg>`,
  )}`;

const PHONE = '+842800000000';
const hours = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
  weekday,
  opensAt: '09:00',
  closesAt: weekday === 7 ? '17:00' : '20:00',
}));

const brandA = {
  spa: {
    displayName: 'Lavender Spa mẫu',
    intro: 'Giới thiệu mẫu của spa.',
    primaryColor: '#b6457f',
    logoUrl: svg('#b6457f', 'Logo'),
    coverUrl: svg('#8a3462', 'Bìa'),
    showPrices: true,
    termsVersion: 'draft-1',
  },
  branches: [
    { id: PORTAL_FIXTURE_BRANCH_ID, name: 'Cơ sở mẫu 1', address: 'Địa chỉ mẫu 1' },
    { id: id('c002'), name: 'Cơ sở mẫu 2', address: 'Địa chỉ mẫu 2' },
  ],
  services: [
    {
      id: PORTAL_FIXTURE_SERVICE_ID,
      name: 'Dịch vụ mẫu A',
      category: 'Chăm sóc da',
      durationMinutes: 60,
      imageUrl: null,
      referencePriceVnd: 500000,
    },
    {
      id: id('c102'),
      name: 'Dịch vụ mẫu B',
      category: 'Chăm sóc da',
      durationMinutes: 45,
      imageUrl: null,
      referencePriceVnd: 350000,
    },
    {
      id: id('c103'),
      name: 'Dịch vụ mẫu C',
      category: 'Thư giãn',
      durationMinutes: 90,
      imageUrl: null,
      referencePriceVnd: 700000,
    },
  ],
  packages: [
    {
      id: PORTAL_FIXTURE_PACKAGE_ID,
      name: 'Gói chăm da mẫu',
      description: 'Mô tả mẫu của gói.',
      imageUrl: svg('#b6457f', 'Gói'),
      referencePriceVnd: 5000000,
      items: [
        { serviceName: 'Dịch vụ mẫu A', sessionsIncluded: 10 },
        { serviceName: 'Dịch vụ mẫu B', sessionsIncluded: 2 },
      ],
    },
    {
      id: id('c302'),
      name: 'Gói thư giãn mẫu',
      description: 'Mô tả mẫu của gói.',
      imageUrl: null,
      referencePriceVnd: 3000000,
      items: [{ serviceName: 'Dịch vụ mẫu C', sessionsIncluded: 5 }],
    },
    {
      id: id('c303'),
      name: 'Gói trẻ hóa mẫu',
      description: null,
      imageUrl: svg('#b6457f', 'Gói'),
      referencePriceVnd: 4200000,
      items: [{ serviceName: 'Dịch vụ mẫu A', sessionsIncluded: 6 }],
    },
  ],
};
const brandB = {
  spa: {
    displayName: 'Sen Xanh mẫu',
    intro: 'Giới thiệu mẫu của spa.',
    primaryColor: '#1f6f5c',
    logoUrl: svg('#1f6f5c', 'Logo'),
    coverUrl: null,
    showPrices: false,
    termsVersion: null,
  },
  branches: [{ id: PORTAL_FIXTURE_BRANCH_ID, name: 'Cơ sở mẫu', address: 'Địa chỉ mẫu' }],
  services: [
    {
      id: PORTAL_FIXTURE_SERVICE_ID,
      name: 'Dịch vụ mẫu A',
      category: 'Chăm sóc da',
      durationMinutes: 60,
      imageUrl: null,
    },
    { id: id('c102'), name: 'Dịch vụ mẫu B', category: null, durationMinutes: 45, imageUrl: null },
  ],
  packages: [
    {
      id: PORTAL_FIXTURE_PACKAGE_ID,
      name: 'Gói chăm da mẫu',
      description: 'Mô tả mẫu của gói.',
      imageUrl: svg('#b6457f', 'Gói'),
      items: [{ serviceName: 'Dịch vụ mẫu A', sessionsIncluded: 10 }],
    },
  ],
};
const empty = {
  spa: { ...brandB.spa, displayName: 'Spa mẫu trống', coverUrl: null },
  branches: [],
  services: [],
  packages: [],
};

/**
 * @typedef {{ id: string; name: string; category: string | null; durationMinutes: number; imageUrl: string | null; referencePriceVnd?: number }} FixtureService
 * @typedef {{ id: string; name: string; description: string | null; imageUrl: string | null; referencePriceVnd?: number; items: { serviceName: string; sessionsIncluded: number }[] }} FixturePackage
 * @typedef {{ spa: Omit<typeof brandA.spa, 'coverUrl' | 'termsVersion'> & { coverUrl: string | null; termsVersion: string | null }; branches: typeof brandA.branches; services: FixtureService[]; packages: FixturePackage[] }} FixtureBrand
 */
/** @param {FixtureBrand} data */
const build = (data, phase2 = false) => {
  const { spa, branches } = data;
  const strip = (/** @type {FixtureService} */ service) =>
    spa.showPrices ? service : { ...service, referencePriceVnd: undefined };
  const services = data.services.map(strip);
  const packages = data.packages.map((pack) =>
    spa.showPrices ? pack : { ...pack, referencePriceVnd: undefined },
  );
  const groups = [...new Set(services.map((service) => service.category))].map((category) => ({
    category,
    services: services
      .filter((service) => service.category === category)
      .map((service) =>
        Object.fromEntries(Object.entries(service).filter(([key]) => key !== 'category')),
      ),
  }));
  const branchSummary = (/** @type {typeof branches[number]} */ branch) => ({
    ...branch,
    publicPhoneE164: PHONE,
    zaloUrl: null,
  });
  return {
    home: {
      spa,
      features: { phase2 },
      branches,
      serviceGroups: services.length === 0 ? [] : groups,
    },
    branches: branches.map(branchSummary),
    services,
    packages,
    detail: (/** @type {typeof branches[number]} */ branch) => ({
      ...branchSummary(branch),
      openingHours: hours,
      closures: [],
      services,
    }),
    manifest: {
      id: '/khach/',
      start_url: '/khach/',
      scope: '/khach/',
      name: spa.displayName,
      short_name: spa.displayName.slice(0, 12),
      display: 'standalone',
      background_color: '#ffffff',
      theme_color: spa.primaryColor,
      icons: [
        { src: '/api/brand/icon/icon-192', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/api/brand/icon/icon-512', sizes: '512x512', type: 'image/png', purpose: 'any' },
        {
          src: '/api/brand/icon/icon-512-maskable',
          sizes: '512x512',
          type: 'image/png',
          purpose: 'maskable',
        },
      ],
    },
  };
};
const built = {
  brandA: build(brandA),
  brandAPhase2: build(brandA, true),
  brandB: build(brandB),
  empty: build(empty),
};

/**
 * @param {'brandA' | 'brandAPhase2' | 'brandB' | 'empty' | 'error' | 'off'} variant
 * @param {string} path
 * @param {string} method
 */
export function portalPublicFixture(variant, path, method) {
  if (method !== 'GET') return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
  if (variant === 'error') return { status: 500, body: { code: 'UI_SHOTS_ERROR' } };
  if (variant === 'off') return { status: 404, body: { code: 'PORTAL_UNAVAILABLE' } };
  const pathname = new URL(path, 'http://ui-shots.local').pathname;
  const data = built[variant];
  const notFound = { status: 404, body: { code: 'NOT_FOUND' } };
  const ok = (/** @type {unknown} */ body) => ({ status: 200, body });
  if (pathname === '/api/portal/public/home') return ok(data.home);
  if (pathname === '/api/portal/public/manifest') return ok(data.manifest);
  if (pathname === '/api/portal/public/branches') return ok({ branches: data.branches });
  if (pathname === '/api/portal/public/services') return ok({ services: data.services });
  if (pathname === '/api/portal/public/slots') {
    return ok({
      slots: [
        { startsAt: '2026-12-10T02:00:00.000Z', endsAt: '2026-12-10T03:00:00.000Z' },
        { startsAt: '2026-12-10T04:00:00.000Z', endsAt: '2026-12-10T05:00:00.000Z' },
      ],
      startMode: 'step',
      exactStartAllowed: false,
      slotStepMinutes: 15,
    });
  }
  if (pathname === '/api/portal/public/packages') return ok({ packages: data.packages });
  const packageMatch = /^\/api\/portal\/public\/packages\/([^/]+)$/.exec(pathname);
  if (packageMatch) {
    const pack = data.packages.find((one) => one.id === packageMatch[1]);
    return pack ? ok(pack) : notFound;
  }
  const branchMatch = /^\/api\/portal\/public\/branches\/([^/]+)$/.exec(pathname);
  if (branchMatch) {
    const branch = data.home.branches.find((one) => one.id === branchMatch[1]);
    return branch ? ok(data.detail(branch)) : notFound;
  }
  const serviceMatch = /^\/api\/portal\/public\/services\/([^/]+)$/.exec(pathname);
  if (serviceMatch) {
    const service = data.services.find((one) => one.id === serviceMatch[1]);
    if (!service) return notFound;
    return ok({
      ...service,
      publicDescription: 'Mô tả mẫu của dịch vụ.',
      branches: data.branches.map(({ id: branchId, name }) => ({ id: branchId, name })),
    });
  }
  return notFound;
}
