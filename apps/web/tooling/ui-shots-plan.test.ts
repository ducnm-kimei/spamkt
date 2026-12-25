// @vitest-environment node
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { assert, describe, expect, it, vi } from 'vitest';
import { ONBOARDING_STORAGE_KEY } from '../lib/push/onboarding';
import {
  BOOKING_EXACT_FIXTURE_TOKEN,
  BOOKING_FIXTURE_TOKEN,
  BOOKING_PROPOSAL_FIXTURE_TOKEN,
  INBOX_FIXTURE_CONVERSATION_ID,
} from './ui-shots-fixtures.mjs';
import {
  APPOINTMENT_CONFIRMED_FIXTURE_ID,
  APPOINTMENT_FIXTURE_ID,
  APPOINTMENTS_FIXTURE_DATE,
} from './ui-shots-appointments-fixtures.mjs';
import { SCHEDULE_FIXTURE_DATE } from './ui-shots-schedule-fixtures.mjs';
import { CONSUMPTION_FIXTURE_APPOINTMENT_ID } from './ui-shots-appointment-consumption-fixtures.mjs';
import { PORTAL_FIXTURE_PACKAGE_ID } from './ui-shots-portal-public-fixtures.mjs';
import { ROLE_FIXTURE_ID, STAFF_FIXTURE_ID } from './ui-shots-staff-fixtures.mjs';
import { PLATFORM_FIXTURE_TENANT_ID } from './ui-shots-platform-fixtures.mjs';
import { PORTAL_ME_PACKAGE_ID } from './ui-shots-portal-me-fixtures.mjs';
import { parseArgs, planShots, routes, validateShotStep } from './ui-shots-plan.mjs';

const credentials = { UI_SHOTS_EMAIL: 'owner@example.test', UI_SHOTS_PASSWORD: 'fake-secret-42' };
const purchaseOrderRoutes = [
  ['kho-don-dat-hang', '/kho/don-dat-hang', []],
  ['kho-don-dat-hang-chi-tiet', '/kho/don-dat-hang?id=0199f000-0000-7000-8000-00000000c702', []],
  [
    'kho-don-dat-hang-nhap',
    '/kho/don-dat-hang',
    [{ side: 'product', role: 'button', name: '^Tạo nháp' }],
  ],
  [
    'kho-don-dat-hang-huy',
    '/kho/don-dat-hang?id=0199f000-0000-7000-8000-00000000c701',
    [{ side: 'product', role: 'button', name: '^Hủy đơn' }],
  ],
  [
    'kho-don-dat-hang-dong-thieu',
    '/kho/don-dat-hang?id=0199f000-0000-7000-8000-00000000c702',
    [{ side: 'product', role: 'button', name: '^Đóng thiếu' }],
  ],
  [
    'kho-don-dat-hang-nhan',
    '/kho/don-dat-hang?id=0199f000-0000-7000-8000-00000000c702',
    [{ side: 'product', role: 'button', name: '^Nhận hàng' }],
  ],
] as const;
const purchaseOrderRouteIds = purchaseOrderRoutes.map(([id]) => id).join(',');

// Handoff: .cook2/S8-16/capture-tests-handoff.md:32-37,87-98.
// Real registry: ui-shots-plan.mjs:377-433; parser/planner:510-605.
const warehouseId = '0199f000-0000-7000-8000-00000000c721';
const emptyWarehouseId = '0199f000-0000-7000-8000-00000000c722';
const inventoryRoutes = [
  [
    'kho-dinh-muc',
    '/kho/dinh-muc',
    [{ side: 'demo', role: 'button', name: '^Dịch vụ' }],
    '#/inventory',
  ],
  [
    'kho-dinh-muc-sua',
    '/kho/dinh-muc',
    [
      { side: 'product', role: 'button', name: '^Sửa định mức' },
      { side: 'demo', role: 'button', name: '^Dịch vụ' },
      { side: 'demo', role: 'button', name: '^Định mức tiêu hao' },
    ],
    '#/inventory',
  ],
  ...purchaseOrderRoutes.map(([id, path, steps]) => [id, path, steps, null] as const),
  ['kho-don-dat-hang-loi', '/kho/don-dat-hang?id=0199f000-0000-7000-8000-00000000ffff', [], null],
  ['kho-canh-bao', '/kho/canh-bao', [], null],
  ['kho-canh-bao-sap-het-han', '/kho/canh-bao?kind=expiring', [], null],
  ['kho-canh-bao-het-han', '/kho/canh-bao?kind=expired', [], null],
  ['kho-canh-bao-can-xu-ly', '/kho/canh-bao?kind=pending', [], null],
  [
    'kho-canh-bao-bo-qua',
    '/kho/canh-bao?kind=pending',
    [{ side: 'product', role: 'button', name: '^Bỏ qua' }],
    null,
  ],
  ['kho-canh-bao-rong', `/kho/canh-bao?kind=expired&warehouseId=${emptyWarehouseId}`, [], null],
  ['kho-cai-dat', '/kho/cai-dat', [], null],
  [
    'kho-cai-dat-muc-toi-thieu',
    '/kho/cai-dat',
    [{ side: 'product', role: 'button', name: '^Cấu hình mức tối thiểu' }],
    null,
  ],
  [
    'kho-ton-muc-toi-thieu',
    `/kho/ton?warehouseId=${warehouseId}`,
    [
      { side: 'product', role: 'button', name: '^Cấu hình mức tối thiểu' },
      { side: 'demo', role: 'button', name: '^Tồn kho' },
    ],
    '#/inventory',
  ],
  [
    'kho-canh-bao-dat-hang',
    `/kho/don-dat-hang?from=low_stock&warehouseId=${warehouseId}`,
    [],
    null,
  ],
  [
    'kho-san-pham-import',
    '/kho/san-pham',
    [{ side: 'product', role: 'button', name: '^Nhập từ Excel' }],
    null,
  ],
] as const;
const inventoryRouteIds = inventoryRoutes.map(([id]) => id).join(',');

describe('ui-shots planner', () => {
  const customerAppRoutes = [
    ['khach-trang-chu', '/khach/', 'app khách, đối chiếu mockup.html bằng mắt'],
    ['khach-lieu-trinh', '/khach/lieu-trinh', 'app khách, đối chiếu mockup.html bằng mắt'],
    ['khach-lich-hen', '/khach/lich-hen', 'app khách, đối chiếu mockup.html bằng mắt'],
    ['khach-tai-khoan', '/khach/tai-khoan', 'app khách, đối chiếu mockup.html bằng mắt'],
    ['khach-dang-nhap', '/khach/dang-nhap', 'không có trong demo'],
    ['khach-dang-ky', '/khach/dang-nhap', 'không có trong demo'],
    ['khach-dieu-khoan', '/khach/dieu-khoan', 'không có trong demo'],
  ] as const;

  it.each([
    ['khach-lieu-trinh-danh-sach', '/khach/lieu-trinh', 'portalMeTreatments'],
    ['khach-lieu-trinh-trong', '/khach/lieu-trinh', 'portalMeTreatmentsEmpty'],
    ['khach-lieu-trinh-loi', '/khach/lieu-trinh', 'portalMeTreatmentsError'],
    [
      'khach-lieu-trinh-chi-tiet',
      `/khach/lieu-trinh/${PORTAL_ME_PACKAGE_ID}`,
      'portalMeTreatments',
    ],
  ] as const)('registers the treatments screenshot route %s', (id, productPath, fixture) => {
    expect(routes.find((item) => item.id === id)).toMatchObject({
      productPath,
      demoHash: null,
      auth: 'none',
      fixture,
      steps: [],
    });
  });

  it.each([
    ['khach-dong-y', '/khach/dong-y', 'portalMeConsent'],
    [
      'khach-lieu-trinh-da-khoa',
      `/khach/lieu-trinh/${PORTAL_ME_PACKAGE_ID}`,
      'portalMeClinicalLocked',
    ],
    ['khach-lieu-trinh-da', `/khach/lieu-trinh/${PORTAL_ME_PACKAGE_ID}`, 'portalMeClinical'],
    ['khach-tai-khoan-dong-y', '/khach/tai-khoan', 'portalMeAccount'],
    ['khach-trang-chu-dang-nhap', '/khach/', 'portalMeHome'],
    ['khach-trang-chu-phase2', '/khach/', 'portalMeHomePhase2'],
    ['khach-don-hang-phase2', '/khach/don-hang', 'portalMeHomePhase2'],
    ['khach-tai-khoan-phase2', '/khach/tai-khoan', 'portalMeAccountPhase2'],
  ] as const)('registers the consent screenshot route %s', (id, productPath, fixture) => {
    expect(routes.find((item) => item.id === id)).toMatchObject({
      productPath,
      demoHash: null,
      auth: 'none',
      fixture,
      steps: [],
    });
  });

  it.each(customerAppRoutes)(
    'registers the public customer app route %s',
    (id, productPath, note) => {
      const route = routes.find((item) => item.id === id);
      expect(route).toMatchObject({
        productPath,
        demoHash: null,
        auth: 'none',
        note,
      });
      if (id === 'khach-dang-nhap' || id === 'khach-dang-ky' || id === 'khach-dieu-khoan') {
        expect(route?.fixture).toBe('portalBrandA');
      }
      expect(route?.productPath.startsWith('/khach/')).toBe(true);
    },
  );

  it('has the S12-05c Account notification route', () => {
    const route = routes.find((item) => item.id === 'khach-tai-khoan-thong-bao');
    expect(route).toMatchObject({
      productPath: '/khach/tai-khoan',
      auth: 'none',
      fixture: 'portalMeAccount',
      steps: [],
    });
    expect(route?.fixture?.startsWith('portal')).toBe(true);
  });

  it('opens the register form on the khach-dang-ky screenshot route', () => {
    expect(routes.find((item) => item.id === 'khach-dang-ky')?.steps).toEqual([
      { side: 'product', role: 'button', name: '^Đăng ký' },
    ]);
  });

  it('plans 28 customer app product shots without credentials or demo shots', () => {
    const options = parseArgs(
      [
        '--routes',
        customerAppRoutes.map(([id]) => id).join(','),
        '--widths',
        '390,1280',
        '--modes',
        'light,dark',
        '--only',
        'product',
        '--require-auth',
      ],
      {},
    );
    const shots = planShots(options);
    expect(shots).toHaveLength(28);
    expect(shots.every((shot) => shot.side === 'product' && !shot.skipped)).toBe(true);
    expect(new Set(shots.map(({ file }) => file)).size).toBe(28);
    expect(planShots({ ...options, only: 'demo' })).toEqual([]);
  });

  it.each([
    ['kho-san-pham', '/kho/san-pham', []],
    ['kho-ton', '/kho/ton', [{ side: 'demo', role: 'button', name: '^Tồn kho' }]],
    ['kho-phieu', '/kho/phieu', [{ side: 'demo', role: 'button', name: '^Phiếu kho' }]],
  ] as const)('registers the inventory list route %s', (id, productPath, steps) => {
    const route = routes.find((item) => item.id === id);
    expect(route).toMatchObject({
      productPath,
      demoHash: '#/inventory',
      auth: 'tenant',
      fixture: 'settings',
    });
    expect(route?.steps).toEqual(steps);
  });

  it('plans 12 product and 12 demo inventory list shots without skips', () => {
    const shots = planShots(
      parseArgs(['--routes', 'kho-san-pham,kho-ton,kho-phieu', '--require-auth'], credentials),
    );
    expect(shots).toHaveLength(24);
    expect(shots.filter(({ side }) => side === 'product')).toHaveLength(12);
    expect(shots.filter(({ side }) => side === 'demo')).toHaveLength(12);
    expect(shots.every((shot) => !shot.skipped)).toBe(true);
  });

  it.each(inventoryRoutes)(
    'registers Group V %s with exact path, query and opening sequence',
    (id, productPath, steps, demoHash) => {
      const route = routes.find((item) => item.id === id);
      assert(route, `Expected Group V route ${id}`);
      expect(route).toMatchObject({
        id,
        productPath,
        demoHash,
        auth: 'tenant',
        fixture: 'settings',
      });
      expect(route.host).toBeUndefined();
      expect(route.steps).toEqual(steps);
      if (demoHash === null) expect(route.note).toContain('không có trong demo');
      for (const step of route.steps ?? []) {
        expect(step.fill).toBeUndefined();
        expect(step.selector).toBeUndefined();
        expect(step.name).not.toMatch(/Lưu|Xác nhận|Gửi|submit|confirm/i);
        expect(() => validateShotStep(step)).not.toThrow();
      }
    },
  );

  it('plans all 20 Group V routes as 80 product and 12 demo shots with stable per-ID variants', () => {
    expect(inventoryRoutes).toHaveLength(20);
    const options = parseArgs(['--routes', inventoryRouteIds, '--require-auth'], credentials);
    const shots = planShots(options);
    expect(shots).toHaveLength(92);
    expect(shots.filter(({ side }) => side === 'product')).toHaveLength(80);
    expect(shots.filter(({ side }) => side === 'demo')).toHaveLength(12);
    expect(shots.every((shot) => !shot.skipped)).toBe(true);
    expect(new Set(shots.map(({ file }) => file)).size).toBe(92);
    expect(planShots(options)).toEqual(shots);
    for (const [id, , , demoHash] of inventoryRoutes) {
      const expected = [
        `${id}/product-1280-light.png`,
        `${id}/product-1280-dark.png`,
        `${id}/product-390-light.png`,
        `${id}/product-390-dark.png`,
      ];
      if (demoHash)
        expected.push(
          `${id}/demo-1280-light.png`,
          `${id}/demo-1280-dark.png`,
          `${id}/demo-390-light.png`,
          `${id}/demo-390-dark.png`,
        );
      expect(shots.filter((shot) => shot.id === id).map(({ file }) => file)).toEqual(expected);
    }
  });

  it.each(['product', 'demo'])('filters the Group V %s side to 390 dark', (side) => {
    const shots = planShots(
      parseArgs(
        ['--routes', inventoryRouteIds, '--only', side, '--widths', '390', '--modes', 'dark'],
        credentials,
      ),
    );
    expect(shots.map(({ file }) => file).sort()).toEqual(
      inventoryRoutes
        .filter(([, , , hash]) => side === 'product' || hash !== null)
        .map(([id]) => `${id}/${side}-390-dark.png`)
        .sort(),
    );
  });

  it.each([
    {},
    { UI_SHOTS_EMAIL: credentials.UI_SHOTS_EMAIL },
    { UI_SHOTS_PASSWORD: credentials.UI_SHOTS_PASSWORD },
  ])('skips precisely 80 Group V product shots without complete credentials: %j', (env) => {
    const args = ['--routes', inventoryRouteIds];
    const shots = planShots(parseArgs(args, env));
    expect(shots).toHaveLength(92);
    expect(shots.filter((shot) => shot.skipped === 'missing credentials')).toHaveLength(80);
    expect(shots.filter(({ side }) => side === 'demo').every((shot) => !shot.skipped)).toBe(true);
    expect(() => planShots(parseArgs([...args, '--require-auth'], env))).toThrow(
      'missing credentials',
    );
    const demo = planShots(parseArgs([...args, '--only', 'demo', '--require-auth'], env));
    expect(demo).toHaveLength(12);
    expect(demo.every((shot) => !shot.skipped)).toBe(true);
  });

  it('preserves detail coverage and plans the real My Schedule consumption dialog product-only', () => {
    expect(routes.find((route) => route.id === 'lich-hen-xuat-vat-tu')?.fixture).toBe(
      'appointmentConsumption',
    );
    expect(routes.find((route) => route.id === 'lich-cua-toi-xuat-vat-tu')).toMatchObject({
      productPath: '/lich-cua-toi',
      demoHash: null,
      fixture: 'myDayConsumption',
      steps: [{ side: 'product', role: 'button', name: '^Ghi vật tư đã dùng' }],
    });
    const shots = planShots(parseArgs(['--routes', 'lich-cua-toi-xuat-vat-tu'], credentials));
    expect(shots).toHaveLength(4);
    expect(shots.every((shot) => shot.side === 'product')).toBe(true);
  });

  it('plans 20 public package shots for the customer app (S14-02a)', () => {
    const packageRoutes = [
      ['khach-goi-dich-vu', '/khach/goi-dich-vu', 'portalBrandA'],
      ['khach-goi-dich-vu-trong', '/khach/goi-dich-vu', 'portalEmpty'],
      ['khach-goi-dich-vu-loi', '/khach/goi-dich-vu', 'portalError'],
      [
        'khach-goi-dich-vu-chi-tiet',
        `/khach/goi-dich-vu/${PORTAL_FIXTURE_PACKAGE_ID}`,
        'portalBrandA',
      ],
      [
        'khach-goi-dich-vu-khong-co',
        '/khach/goi-dich-vu/0199f000-0000-7000-8000-00000000ffff',
        'portalBrandA',
      ],
    ] as const;
    for (const [routeId, productPath, fixture] of packageRoutes) {
      expect(routes.find((route) => route.id === routeId)).toMatchObject({
        productPath,
        demoHash: null,
        auth: 'none',
        fixture,
      });
    }
    const ids = packageRoutes.map(([routeId]) => routeId).join(',');
    const shots = planShots(parseArgs(['--routes', ids, '--require-auth'], credentials));
    expect(shots).toHaveLength(20);
    expect(
      shots.every((shot) => shot.side === 'product' && !('skipped' in shot && shot.skipped)),
    ).toBe(true);
    expect(new Set(shots.map((shot) => shot.file)).size).toBe(20);
    const small = planShots(
      parseArgs(['--routes', ids, '--widths', '390', '--modes', 'dark'], credentials),
    );
    expect(small).toHaveLength(5);
  });

  const staffRoutes: [string, string, string, string | undefined, string | null][] = [
    ['thong-bao', '/thong-bao', 'tenant', undefined, null],
    ['lich-lam-viec-nghi', '/lich-lam-viec/nghi', 'tenant', undefined, null],
    ['cai-dat-tin-mau', '/cai-dat/tin-mau', 'tenant', undefined, null],
    ['cai-dat-ung-dung', '/cai-dat/ung-dung', 'tenant', undefined, null],
    ['kenh-zalo-huong-dan', '/cai-dat/kenh-zalo/huong-dan', 'tenant', undefined, null],
    ['kho-nha-cung-cap', '/kho/nha-cung-cap', 'tenant', 'settings', null],
    ['nhan-vien-chi-tiet', `/nhan-vien/${STAFF_FIXTURE_ID}`, 'tenant', 'staffDetail', null],
    ['vai-tro-chi-tiet', `/vai-tro/${ROLE_FIXTURE_ID}`, 'tenant', 'staffDetail', null],
    ['quan-tri-dang-nhap', '/quan-tri/dang-nhap', 'none', undefined, null],
    ['quan-tri', '/quan-tri', 'none', 'platform', '#/admin'],
    ['quan-tri-tenant', `/quan-tri/tenant/${PLATFORM_FIXTURE_TENANT_ID}`, 'none', 'platform', null],
    ['quan-tri-tenant-moi', '/quan-tri/tenant/moi', 'none', 'platform', null],
  ];
  const staffIds = staffRoutes.map(([id]) => id).join(',');

  it.each(staffRoutes)(
    'plans the %s route (S14-02b)',
    (id, productPath, auth, fixture, demoHash) => {
      const route = routes.find((item) => item.id === id);
      expect(route).toMatchObject({ id, productPath, auth, demoHash, steps: [] });
      expect(route?.fixture).toBe(fixture);
      expect(route?.host).toBe(id.startsWith('quan-tri') ? 'platform' : undefined);
    },
  );

  it('plans the 12 staff and platform routes with credentials (S14-02b)', () => {
    const shots = planShots(parseArgs(['--require-auth', '--routes', staffIds], credentials));
    expect(shots.filter((shot) => shot.side === 'product')).toHaveLength(48);
    expect(shots.filter((shot) => shot.side === 'demo')).toHaveLength(4);
    expect(shots.filter((shot) => shot.id === 'quan-tri' && shot.side === 'demo')).toHaveLength(4);
    expect(shots.some((shot) => 'skipped' in shot && shot.skipped)).toBe(false);
  });

  it('skips tenant staff routes without credentials and fails with --require-auth (S14-02b)', () => {
    const shots = planShots(parseArgs(['--routes', staffIds], {}));
    const tenantIds = staffRoutes.filter(([, , auth]) => auth === 'tenant').map(([id]) => id);
    for (const shot of shots.filter((s) => s.side === 'product' && tenantIds.includes(s.id))) {
      expect(shot).toMatchObject({ skipped: 'missing credentials' });
    }
    expect(() => planShots(parseArgs(['--require-auth', '--routes', staffIds], {}))).toThrow(
      /missing credentials/,
    );
  });

  it('plans the complete default matrix with deterministic unique filenames', () => {
    const options = parseArgs([], credentials);
    const shots = planShots(options);
    // Previous 500 + 44 public customer app shots (S10-25a) + 12 portal settings shots (S10-25b) + 4 exact booking shots (S18-04a) + 16 S18-12b shots + 12 S11-07c auth/terms shots + 8 S11-06b customer profile app shots + 16 S20-01d billing shots (4 routes × 4 shots) + 24 S12-04c shots (6 product-only portal-me routes × 4 shots) + 4 S12-05c Account notification shots + 32 S13-02 customer package shots (8 routes × 4 shots) + 16 S13-05c treatments shots (4 routes × 4 shots) + 16 S13-06c consent/clinical shots (4 routes × 4 shots) + 16 S13-07c logged-in home/orders/account shots (4 routes × 4 shots) + 16 S24-03b2 portal code product-only shots (4 routes × 4 shots) + 20 S14-02a public package shots (5 routes × 4 shots) + 52 S14-02b staff/platform shots (11 product-only routes × 4 + quan-tri 8) + 4 S25-06 product import dialog shots (1 product-only route × 4) + 16 S25-05 retail shots (4 routes × 4 shots) + 12 S30-03d walk-in shots (1 demo-paired route × 8, 1 product-only × 4) + 8 S34-03c Zalo dialog shots (2 product-only routes × 4).
    expect(shots).toHaveLength(636 + 4 + 32 + 16 + 16 + 16 + 16 + 20 + 52 + 4 + 16 + 12 + 8);
    expect(shots[0]).toMatchObject({
      id: 'login',
      side: 'product',
      width: 1280,
      mode: 'light',
      file: 'login/product-1280-light.png',
    });
    expect(new Set(shots.map((shot) => shot.file)).size).toBe(shots.length);
    expect(planShots(options)).toEqual(shots);
    expect(shots.filter((shot) => shot.id === 'account')).toHaveLength(4);
    expect(shots.some((shot) => shot.id === 'account' && shot.side === 'demo')).toBe(false);
    expect(routes.find((route) => route.id === 'account')?.note).toBe('không có trong demo');
    const portalShots = shots.filter((shot) => shot.id === 'cai-dat-app-khach');
    expect(portalShots).toHaveLength(8);
    for (const side of ['product', 'demo']) {
      expect(
        portalShots.filter((shot) => shot.side === side).map(({ width, mode }) => [width, mode]),
      ).toEqual([
        [1280, 'light'],
        [1280, 'dark'],
        [390, 'light'],
        [390, 'dark'],
      ]);
    }
  });

  it('plans the public booking fixture route with a stable token', () => {
    const route = routes.find((item) => item.id === 'dat-lich');
    expect(route).toMatchObject({
      auth: 'none',
      fixture: 'booking',
      demoHash: '#/book/q1',
      steps: [],
    });
    expect(route?.productPath).toBe(`/dat-lich/${BOOKING_FIXTURE_TOKEN}`);
    expect(route?.productPath).toMatch(/\/dat-lich\/[A-Za-z0-9_-]{43}$/);
  });

  it('plans inventory recipes with settings fixtures in all four product and demo variants', () => {
    expect(routes.find((route) => route.id === 'kho-dinh-muc')).toMatchObject({
      productPath: '/kho/dinh-muc',
      demoHash: '#/inventory',
      auth: 'tenant',
      fixture: 'settings',
      steps: [{ side: 'demo', role: 'button', name: '^Dịch vụ' }],
    });
    const shots = planShots(parseArgs(['--routes', 'kho-dinh-muc', '--require-auth'], credentials));
    expect(shots).toHaveLength(8);
    for (const side of ['product', 'demo']) {
      expect(
        shots.filter((shot) => shot.side === side).map((shot) => [shot.width, shot.mode]),
      ).toEqual([
        [1280, 'light'],
        [1280, 'dark'],
        [390, 'light'],
        [390, 'dark'],
      ]);
    }
    expect(shots.every((shot) => !shot.skipped)).toBe(true);
  });

  it('opens the recipe editors using only the exact safe button sequence', () => {
    const route = routes.find((item) => item.id === 'kho-dinh-muc-sua');
    expect(route).toMatchObject({
      productPath: '/kho/dinh-muc',
      demoHash: '#/inventory',
      auth: 'tenant',
      fixture: 'settings',
    });
    expect(route?.steps).toEqual([
      { side: 'product', role: 'button', name: '^Sửa định mức' },
      { side: 'demo', role: 'button', name: '^Dịch vụ' },
      { side: 'demo', role: 'button', name: '^Định mức tiêu hao' },
    ]);
    const shots = planShots(
      parseArgs(['--routes', 'kho-dinh-muc-sua', '--require-auth'], credentials),
    );
    expect(shots.map((shot) => shot.file)).toEqual([
      'kho-dinh-muc-sua/product-1280-light.png',
      'kho-dinh-muc-sua/product-1280-dark.png',
      'kho-dinh-muc-sua/product-390-light.png',
      'kho-dinh-muc-sua/product-390-dark.png',
      'kho-dinh-muc-sua/demo-1280-light.png',
      'kho-dinh-muc-sua/demo-1280-dark.png',
      'kho-dinh-muc-sua/demo-390-light.png',
      'kho-dinh-muc-sua/demo-390-dark.png',
    ]);
    expect(shots.every((shot) => !shot.skipped)).toBe(true);
  });

  it.each(['product', 'demo'])('filters recipe snapshot names for the %s side', (side) => {
    const shots = planShots(
      parseArgs(
        [
          '--routes',
          'kho-dinh-muc,kho-dinh-muc-sua',
          '--widths',
          '390',
          '--modes',
          'dark',
          '--only',
          side,
        ],
        credentials,
      ),
    );
    expect(shots.map((shot) => shot.file)).toEqual([
      `kho-dinh-muc/${side}-390-dark.png`,
      `kho-dinh-muc-sua/${side}-390-dark.png`,
    ]);
  });

  it.each(purchaseOrderRoutes)(
    'plans the purchase-order route %s with only safe opening clicks',
    (id, productPath, steps) => {
      const route = routes.find((item) => item.id === id);
      assert(route, `Expected purchase-order route ${id}`);
      expect(route).toMatchObject({
        id,
        productPath,
        demoHash: null,
        auth: 'tenant',
        fixture: 'settings',
      });
      expect(route.steps).toEqual(steps);
      expect(route.note).toContain('không có trong demo');
      expect(new URL(route.productPath, 'http://product.test').pathname).toBe('/kho/don-dat-hang');
      for (const step of route.steps ?? []) {
        expect(() => validateShotStep(step)).not.toThrow();
      }
    },
  );

  it('plans exactly 24 unique product purchase-order shots across both widths and modes', () => {
    expect(routes.filter(({ id }) => id.startsWith('kho-don-dat-hang'))).toHaveLength(7);
    const args = ['--routes', purchaseOrderRouteIds, '--require-auth'];
    const shots = planShots(parseArgs(args, credentials));
    expect(shots).toHaveLength(24);
    expect(shots.every((shot) => shot.side === 'product' && !shot.skipped)).toBe(true);
    expect(new Set(shots.map(({ file }) => file)).size).toBe(24);
    for (const [id] of purchaseOrderRoutes) {
      expect(shots.filter((shot) => shot.id === id).map(({ file }) => file)).toEqual([
        `${id}/product-1280-light.png`,
        `${id}/product-1280-dark.png`,
        `${id}/product-390-light.png`,
        `${id}/product-390-dark.png`,
      ]);
    }
    expect(planShots(parseArgs(args, credentials))).toEqual(shots);
    expect(planShots(parseArgs([...args, '--only', 'product'], credentials))).toEqual(shots);
    expect(planShots(parseArgs([...args, '--only', 'demo'], {}))).toEqual([]);
  });

  it.each([
    {},
    { UI_SHOTS_EMAIL: credentials.UI_SHOTS_EMAIL },
    { UI_SHOTS_PASSWORD: credentials.UI_SHOTS_PASSWORD },
  ])('requires complete tenant credentials for purchase-order captures: %j', (env) => {
    const args = ['--routes', purchaseOrderRouteIds];
    const shots = planShots(parseArgs(args, env));
    expect(shots).toHaveLength(24);
    expect(shots.every((shot) => shot.skipped === 'missing credentials')).toBe(true);
    expect(() => planShots(parseArgs([...args, '--require-auth'], env))).toThrow(
      'missing credentials',
    );
  });

  it('filters purchase-order captures to the requested product width and mode', () => {
    const shots = planShots(
      parseArgs(
        [
          '--routes',
          purchaseOrderRouteIds,
          '--only',
          'product',
          '--widths',
          '390',
          '--modes',
          'dark',
          '--require-auth',
        ],
        credentials,
      ),
    );
    expect(shots.map(({ file }) => file).sort()).toEqual(
      purchaseOrderRoutes.map(([id]) => `${id}/product-390-dark.png`).sort(),
    );
  });

  it('plans shared booking steps through time, information and thank-you', () => {
    const timeSteps = [
      { side: 'both', selector: 'input[type="radio"]' },
      { side: 'product', role: 'button', name: '^Tiếp tục' },
      { side: 'demo', selector: 'button[type="submit"]' },
    ];
    const informationSteps = [
      ...timeSteps,
      { side: 'product', selector: 'ul li button' },
      { side: 'demo', selector: '.slots button:not([disabled])' },
      { side: 'demo', selector: 'button[type="submit"]' },
    ];
    const thanksSteps = [
      ...informationSteps,
      { side: 'demo', selector: 'input[required]', fill: 'Khách mẫu' },
      { side: 'demo', selector: 'input[inputmode="tel"]', fill: '0900000000' },
      { side: 'both', selector: 'input[type="checkbox"]' },
      { side: 'product', role: 'button', name: '^Xác nhận đặt lịch' },
      { side: 'demo', selector: 'button[type="submit"]' },
    ];
    for (const [id, steps] of [
      ['dat-lich-gio', timeSteps],
      ['dat-lich-thong-tin', informationSteps],
      ['dat-lich-cam-on', thanksSteps],
    ] as const) {
      expect(routes.find((route) => route.id === id)).toMatchObject({
        productPath: `/dat-lich/${BOOKING_FIXTURE_TOKEN}`,
        demoHash: '#/book/q1',
        auth: 'none',
        fixture: 'booking',
        steps,
        note: 'dữ liệu giả; đếm ngược giữ chỗ lệch vài giây giữa các lần chụp',
      });
      expect(planShots(parseArgs(['--routes', id], {}))).toHaveLength(8);
    }
    const plannedInformation = routes.find((route) => route.id === 'dat-lich-thong-tin')?.steps;
    const plannedTime = routes.find((route) => route.id === 'dat-lich-gio')?.steps;
    expect(plannedInformation?.slice(0, plannedTime?.length)).toEqual(plannedTime);
    expect(
      routes
        .find((route) => route.id === 'dat-lich-cam-on')
        ?.steps?.slice(0, plannedInformation?.length),
    ).toEqual(plannedInformation);
  });

  it('plans the public proposal fixture without a demo counterpart', () => {
    expect(routes.find((route) => route.id === 'dat-lich-de-xuat')).toMatchObject({
      productPath: `/dat-lich/${BOOKING_PROPOSAL_FIXTURE_TOKEN}`,
      demoHash: null,
      auth: 'none',
      fixture: 'booking',
      steps: [],
      note: 'dữ liệu giả',
    });
    const shots = planShots(parseArgs(['--routes', 'dat-lich-de-xuat'], {}));
    expect(shots).toHaveLength(4);
    expect(shots.every((shot) => shot.side === 'product' && !shot.skipped)).toBe(true);
  });

  it('plans the exact-time public booking fixture on the product side only', () => {
    expect(routes.find((route) => route.id === 'dat-lich-gio-chinh-xac')).toMatchObject({
      productPath: `/dat-lich/${BOOKING_EXACT_FIXTURE_TOKEN}`,
      demoHash: null,
      auth: 'none',
      fixture: 'booking',
      steps: [
        { side: 'product', selector: 'input[type="radio"]' },
        { side: 'product', role: 'button', name: '^Tiếp tục' },
      ],
      note: 'không có trong demo; dữ liệu giả',
    });
    const shots = planShots(parseArgs(['--routes', 'dat-lich-gio-chinh-xac'], {}));
    expect(shots).toHaveLength(4);
    expect(shots.every((shot) => shot.side === 'product' && !shot.skipped)).toBe(true);
  });

  it('registers the retail screenshot routes', () => {
    for (const id of ['ban-le', 'ban-le-gio-hang', 'ban-le-bien-lai', 'ban-le-don-gan-day']) {
      expect(routes.find((route) => route.id === id)).toMatchObject({
        productPath: '/ban-le',
        demoHash: null,
        auth: 'tenant',
        fixture: 'retail',
      });
    }
    expect(routes.find((route) => route.id === 'ban-le-bien-lai')?.waitFor).toBe(
      'h2:has-text("Đã tạo đơn")',
    );
    const shots = planShots(parseArgs(['--routes', 'ban-le'], credentials));
    expect(shots.length).toBeGreaterThan(0);
    expect(shots.every((shot) => shot.side === 'product' && !shot.skipped)).toBe(true);
  });

  it('settles delayed UI results after every step even when network idle already resolved', async () => {
    const runner = await readFile(
      new URL('../../../scripts/ui-shots/run.mjs', import.meta.url),
      'utf8',
    );
    // Execute the actual runner loop without starting its Docker/browser entry point.
    const stepLoop = runner.slice(
      runner.indexOf('    for (const step of route.steps ?? []) {'),
      runner.indexOf('    // The demo login ships fake filled credentials'),
    );
    const settleConstant = runner.match(/^const SETTLE_MS = \d+;$/m)?.[0] ?? '';
    const displayed: string[] = [];
    let state = 'loading';
    vi.useFakeTimers();
    try {
      const result = runInNewContext(
        `(async () => { ${settleConstant}\n${stepLoop}\nreturn readState(); })()`,
        {
          route: {
            steps: [
              { side: 'product', selector: 'button' },
              { side: 'product', selector: 'button' },
            ],
          },
          shot: { side: 'product', width: 390 },
          readState: () => state,
          page: {
            locator: () => ({
              first: () => ({
                click: async () => {
                  displayed.push(state);
                  state = 'loading';
                  setTimeout(() => {
                    state = 'ready';
                  }, 250);
                },
              }),
            }),
            waitForLoadState: async () => {},
            waitForTimeout: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
          },
        },
      ) as Promise<string>;
      await vi.advanceTimersByTimeAsync(600);
      expect(await result).toBe('ready');
      expect(displayed).toEqual(['loading', 'ready']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows only approved fake values in input or textarea fill steps', () => {
    const fills = routes
      .flatMap((route) => route.steps ?? [])
      .filter((step) => step.fill !== undefined);
    expect(new Set(fills.map((step) => step.fill))).toEqual(new Set(['Khách mẫu', '0900000000']));
    for (const step of fills) expect(() => validateShotStep(step)).not.toThrow();
    expect(() =>
      validateShotStep({ side: 'demo', selector: 'textarea', fill: 'Khách mẫu' }),
    ).not.toThrow();
  });

  it.each([
    { side: 'demo', selector: 'button', fill: 'Khách mẫu' },
    { side: 'demo', selector: 'input[required]', fill: 'Unknown name' },
    { side: 'demo', selector: 'input[inputmode="tel"]', fill: '0912345678' },
    { side: 'demo', role: 'button', fill: 'Khách mẫu' },
    { side: 'demo', selector: 'input, button', fill: 'Khách mẫu' },
    { side: 'demo', selector: 'input + button', fill: 'Khách mẫu' },
  ] as const)('rejects unsafe fill step %j', (step) => {
    expect(() => validateShotStep(step)).toThrow();
  });

  it('plans static inbox fixture routes and click steps without changing old routes', () => {
    const fixtureId = INBOX_FIXTURE_CONVERSATION_ID;
    for (const id of ['inbox-data', 'inbox-thread', 'inbox-panel']) {
      const route = routes.find((item) => item.id === id);
      expect(route).toMatchObject({ fixture: 'inbox', auth: 'tenant', demoHash: '#/chat' });
      if (id !== 'inbox-data') expect(route?.productPath).toBe(`/hop-chat/${fixtureId}`);
    }
    expect(routes.find((route) => route.id === 'inbox-data')?.steps).toEqual([]);
    expect(routes.find((route) => route.id === 'inbox-thread')?.steps).toEqual([
      { side: 'demo', selector: '.conversation' },
    ]);
    expect(routes.find((route) => route.id === 'inbox-panel')?.steps).toEqual([
      { side: 'demo', selector: '.conversation' },
      { side: 'both', role: 'button', name: '^Thông tin khách', maxWidth: 1100 },
    ]);
    expect(routes.find((route) => route.id === 'inbox-appointments')).toMatchObject({
      productPath: `/hop-chat/${fixtureId}`,
      demoHash: '#/chat',
      auth: 'tenant',
      fixture: 'inbox',
      steps: routes.find((route) => route.id === 'inbox-panel')?.steps,
      note: 'thẻ lịch hẹn sắp tới; giờ tính theo đồng hồ khi chụp',
    });
    expect(routes.find((route) => route.id === 'inbox-appointments')?.steps).toEqual(
      routes.find((route) => route.id === 'inbox-panel')?.steps,
    );
    expect(planShots(parseArgs(['--routes', 'inbox-appointments'], credentials))).toHaveLength(8);
    const panel = { side: 'both', role: 'button', name: '^Thông tin khách', maxWidth: 1100 };
    const open = { side: 'product', role: 'button', name: '^Gửi mã app khách' };
    const send = { side: 'product', role: 'button', name: '^Gửi mã$' };
    const view = { side: 'product', role: 'button', name: '^Xem mã$' };
    const portalRoutes = [
      ['inbox-portal-code', 'inbox', [panel, open]],
      ['inbox-portal-code-sent', 'inbox', [panel, open, send]],
      ['inbox-portal-code-reveal', 'inbox', [panel, open, send, view]],
    ] as const;
    for (const [id, fixture, steps] of portalRoutes) {
      expect(routes.find((route) => route.id === id)).toMatchObject({
        productPath: `/hop-chat/${fixtureId}`,
        demoHash: null,
        auth: 'tenant',
        fixture,
        steps,
        note: 'không có trong demo; dữ liệu giả',
      });
      expect(planShots(parseArgs(['--routes', id], credentials))).toHaveLength(4);
    }
    const codeSteps = routes.find((route) => route.id === 'ho-so-app-khach-ma')?.steps ?? [];
    expect(routes.find((route) => route.id === 'ho-so-app-khach-xem-ma')).toMatchObject({
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [...codeSteps, view],
    });
    expect(planShots(parseArgs(['--routes', 'ho-so-app-khach-xem-ma'], credentials))).toHaveLength(
      4,
    );
    expect(routes.find((route) => route.id === 'cai-dat-dat-lich')).toMatchObject({
      productPath: '/cai-dat/dat-lich',
      demoHash: null,
      auth: 'tenant',
      fixture: 'settings',
      steps: [],
      note: 'không có trong demo; dữ liệu giả',
    });
    expect(planShots(parseArgs(['--routes', 'cai-dat-dat-lich'], credentials))).toHaveLength(4);
    expect(routes.find((route) => route.id === 'cai-dat-dat-lich')?.note).toBe(
      'không có trong demo; dữ liệu giả',
    );
    for (const route of routes) {
      expect(() => new URL(route.productPath, 'http://product.test')).not.toThrow();
      if (
        ![
          'inbox-data',
          'inbox-thread',
          'inbox-panel',
          'inbox-appointments',
          'inbox-portal-code',
          'inbox-portal-code-sent',
          'inbox-portal-code-reveal',
          'ho-so-app-khach-xem-ma',
          'cai-dat-dat-lich',
          'kho-nha-cung-cap',
          'nhan-vien-chi-tiet',
          'vai-tro-chi-tiet',
          'quan-tri',
          'quan-tri-tenant',
          'quan-tri-tenant-moi',
          'kho-san-pham',
          'kho-ton',
          'kho-phieu',
          'kho-dinh-muc',
          'kho-dinh-muc-sua',
          'kho-don-dat-hang',
          'kho-don-dat-hang-chi-tiet',
          'kho-don-dat-hang-nhap',
          'kho-don-dat-hang-huy',
          'kho-don-dat-hang-dong-thieu',
          'kho-don-dat-hang-nhan',
          ...inventoryRoutes.map(([id]) => id),
          'dat-lich',
          'dat-lich-gio',
          'dat-lich-thong-tin',
          'dat-lich-cam-on',
          'dat-lich-de-xuat',
          'dat-lich-gio-chinh-xac',
          'lich-hen-ngay',
          'lich-hen-tuan',
          'lich-hen-cho-duyet',
          'lich-hen-chi-tiet',
          'lich-hen-form',
          'lich-hen-tai-quay',
          'lich-hen-form-gio-chinh-xac',
          'lich-hen-xuat-vat-tu',
          'lich-cua-toi-xuat-vat-tu',
          'lich-lam-viec-ngay',
          'lich-lam-viec-tuan',
          'lich-lam-viec-nguoi',
          'tong-quan',
          'bao-cao',
          'lich-cua-toi',
          'cai-dat-ca-lam',
          'campaign',
          'campaign-chi-tiet',
          'campaign-tao',
          'campaign-su-kien',
          'campaign-drip',
          'campaign-bao-cao',
          'campaign-segment',
          'campaign-segment-chon-tay',
          'cai-dat-campaign',
          'cai-dat-dat-lich-ky-nang',
          'cai-dat-dat-lich-nang-cao',
          'khach-nhap',
          'khach-xuat',
          'ho-so-nhan-zalo',
          'khach-tim-zalo',
          'ho-so-campaign',
          'ho-so-don-thu',
          'ho-so-tao-don',
          'ho-so-thu-tien',
          'ho-so-lieu-trinh',
          'ho-so-lieu-trinh-trong',
          'ho-so-lieu-trinh-loi',
          'ho-so-tao-goi',
          'ho-so-sua-goi',
          'ho-so-tru-buoi',
          'ho-so-hoan-buoi',
          'ho-so-huy-goi',
          'ho-so-tao-goi',
          'ho-so-sua-goi',
          'ho-so-tru-buoi',
          'ho-so-hoan-buoi',
          'ho-so-huy-goi',
          'ho-so-tai-quay',
          'khach-dang-no',
          'ho-so-app-khach',
          'ho-so-app-khach-ma',
          'quan-tri-kenh-zalo',
          'quan-tri-kenh-zalo-tenant',
          'ban-le',
          'ban-le-gio-hang',
          'ban-le-bien-lai',
          'ban-le-don-gan-day',
        ].includes(route.id) &&
        !route.fixture?.startsWith('portal')
      ) {
        expect(route.fixture).toBeUndefined();
      }
      for (const step of route.steps ?? []) {
        expect(['product', 'demo', 'both']).toContain(step.side);
      }
    }
  });

  it('uses the trailing-slash portal root so the shot runner sees no redirect', () => {
    const roots = routes.filter((route) => /^\/khach\/?$/.test(route.productPath));
    expect(roots.length).toBeGreaterThan(0);
    for (const route of roots) expect(route.productPath).toBe('/khach/');
  });

  it('plans appointment fixture routes with the expected targets and demo interactions', () => {
    const expected = [
      ['lich-hen-ngay', `/lich-hen?tab=ngay&date=${APPOINTMENTS_FIXTURE_DATE}`, []],
      [
        'lich-hen-tuan',
        `/lich-hen?tab=tuan&date=${APPOINTMENTS_FIXTURE_DATE}`,
        [{ side: 'demo', role: 'button', name: '^Theo tuần' }],
      ],
      [
        'lich-hen-cho-duyet',
        '/lich-hen?tab=cho-duyet',
        [{ side: 'demo', role: 'button', name: '^Chờ duyệt' }],
      ],
      [
        'lich-hen-chi-tiet',
        `/lich-hen?tab=ngay&date=${APPOINTMENTS_FIXTURE_DATE}&id=${APPOINTMENT_FIXTURE_ID}`,
        [{ side: 'demo', selector: '.appointment-block' }],
      ],
      [
        'lich-hen-form',
        `/lich-hen?tab=ngay&date=${APPOINTMENTS_FIXTURE_DATE}`,
        [{ side: 'both', role: 'button', name: '^Tạo lịch hẹn' }],
      ],
    ] as const;
    for (const [id, productPath, steps] of expected) {
      const route = routes.find((item) => item.id === id);
      expect(route).toMatchObject({
        productPath,
        demoHash: '#/appointments',
        auth: 'tenant',
        fixture: 'appointments',
        steps,
      });
      expect(new URL(productPath, 'http://product.test').pathname).toBe('/lich-hen');
    }
    expect(routes.filter((route) => route.id.startsWith('lich-hen-'))).toHaveLength(8);
  });

  it('plans the walk-in routes on their own fixture (S30-03d)', () => {
    for (const [id, demoHash, count] of [
      ['lich-hen-tai-quay', '#/appointments', 8],
      ['ho-so-tai-quay', null, 4],
    ] as const) {
      expect(routes.find((route) => route.id === id)).toMatchObject({
        demoHash,
        auth: 'tenant',
        fixture: 'walkIn',
      });
      expect(planShots(parseArgs(['--require-auth', '--routes', id], credentials))).toHaveLength(
        count,
      );
    }
  });

  it.each([
    [
      'lich-hen-form-gio-chinh-xac',
      `/lich-hen?tab=ngay&date=${APPOINTMENTS_FIXTURE_DATE}&id=${APPOINTMENT_CONFIRMED_FIXTURE_ID}`,
      'appointments',
      [
        { side: 'product', role: 'button', name: '^Sửa lịch' },
        { side: 'product', selector: 'input[type="time"]', maxWidth: 1100 },
      ],
    ],
    ['cai-dat-dat-lich-ky-nang', '/cai-dat/dat-lich#booking-setup-skills', 'settings', []],
    [
      'cai-dat-dat-lich-nang-cao',
      '/cai-dat/dat-lich',
      'settings',
      [{ side: 'product', selector: 'summary:has-text("Nâng cao: tin nhắn tự động")' }],
    ],
  ] as const)('registers the S18-12b product-only route %s', (id, productPath, fixture, steps) => {
    expect(routes.find((route) => route.id === id)).toMatchObject({
      productPath,
      demoHash: null,
      auth: 'tenant',
      fixture,
      steps,
      note: 'không có trong demo; dữ liệu giả',
    });
    const shots = planShots(parseArgs(['--routes', id], credentials));
    expect(shots).toHaveLength(4);
    expect(shots.every((shot) => shot.side === 'product' && !shot.skipped)).toBe(true);
  });

  it('plans the appointment materials detail product-only with its read-only fixture', () => {
    expect(routes.find((route) => route.id === 'lich-hen-xuat-vat-tu')).toMatchObject({
      productPath: `/lich-hen?tab=ngay&date=${APPOINTMENTS_FIXTURE_DATE}&id=${CONSUMPTION_FIXTURE_APPOINTMENT_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'appointmentConsumption',
      steps: [],
    });
    const shots = planShots(parseArgs(['--routes', 'lich-hen-xuat-vat-tu'], credentials));
    expect(shots.map((shot) => shot.file)).toEqual([
      'lich-hen-xuat-vat-tu/product-1280-light.png',
      'lich-hen-xuat-vat-tu/product-1280-dark.png',
      'lich-hen-xuat-vat-tu/product-390-light.png',
      'lich-hen-xuat-vat-tu/product-390-dark.png',
    ]);
    expect(() =>
      planShots(parseArgs(['--routes', 'lich-hen-xuat-vat-tu', '--require-auth'], {})),
    ).toThrow('missing credentials');
  });

  it.each(['ngay', 'tuan', 'nguoi'] as const)('plans the work schedule route (%s)', (tab) => {
    const id = `lich-lam-viec-${tab}`;
    expect(routes.find((route) => route.id === id)).toMatchObject({
      productPath: `/lich-lam-viec?tab=${tab}&date=${SCHEDULE_FIXTURE_DATE}`,
      demoHash: '#/shifts',
      auth: 'tenant',
      fixture: 'schedule',
      steps: [],
      note: 'dữ liệu giả; ngày cố định',
    });
    expect(planShots(parseArgs(['--routes', id], {}))).toHaveLength(8);
  });

  it.each([
    ['tong-quan', '/', '#/'],
    ['bao-cao', '/bao-cao?from=2026-10-28&to=2026-11-03', '#/reports'],
  ] as const)('plans the overview route (%s)', (id, productPath, demoHash) => {
    expect(routes.find((route) => route.id === id)).toMatchObject({
      productPath,
      demoHash,
      auth: 'tenant',
      fixture: 'overview',
      steps: [],
    });
    expect(planShots(parseArgs(['--routes', id], {}))).toHaveLength(8);
    const withAuth = planShots(parseArgs(['--routes', id], credentials));
    expect(withAuth).toHaveLength(8);
    expect(withAuth.some((shot) => 'skipped' in shot && shot.skipped)).toBe(false);
  });

  it.each([
    ['lich-cua-toi', '/lich-cua-toi'],
    ['cai-dat-ca-lam', '/cai-dat/ca-lam'],
  ] as const)('plans the shifts route (%s) without a demo side', (id, productPath) => {
    expect(routes.find((route) => route.id === id)).toMatchObject({
      productPath,
      demoHash: null,
      auth: 'tenant',
      fixture: 'shifts',
      steps: [],
    });
    const shots = planShots(parseArgs(['--routes', id], {}));
    expect(shots).toHaveLength(4);
    expect(shots.some((shot) => shot.side === 'demo')).toBe(false);
  });

  it.each([
    ['campaign', '/campaign', '#/campaigns', [], 'dữ liệu giả'],
    [
      'campaign-chi-tiet',
      '/campaign/0199f000-0000-7000-8000-00000000c101',
      '#/campaigns',
      [{ side: 'demo', role: 'button', name: '^Xem chi tiết' }],
      'dữ liệu giả; sản phẩm là trang, demo là hộp thoại',
    ],
    [
      'campaign-su-kien',
      '/campaign?loai=su-kien',
      '#/campaigns',
      [],
      'dữ liệu giả; tab Sự kiện; demo chỉ có danh sách chung',
    ],
    [
      'campaign-drip',
      '/campaign/0199f000-0000-7000-8000-00000000c107',
      null,
      [],
      'không có trong demo; dữ liệu giả; chuỗi drip, sơ đồ bước',
    ],
    [
      'campaign-bao-cao',
      '/campaign/0199f000-0000-7000-8000-00000000c105',
      null,
      [],
      'không có trong demo; dữ liệu giả; báo cáo của campaign đã xong',
    ],
    [
      'campaign-tao',
      '/campaign/moi',
      '#/campaigns',
      [{ side: 'demo', role: 'button', name: '^Tạo campaign' }],
      'dữ liệu giả; bước 1; demo điền sẵn tên',
    ],
    [
      'campaign-segment',
      '/campaign/segment?sua=0199f000-0000-7000-8000-00000000c201',
      null,
      [{ side: 'product', role: 'button', name: '^Xem số khách' }],
      'không có trong demo; dữ liệu giả',
    ],
    [
      'campaign-segment-chon-tay',
      '/campaign/segment?sua=0199f000-0000-7000-8000-00000000c203',
      null,
      [{ side: 'product', role: 'button', name: '^Xem số khách' }],
      'không có trong demo; dữ liệu giả',
    ],
    ['cai-dat-campaign', '/cai-dat/campaign', null, [], 'không có trong demo; dữ liệu giả'],
  ] as const)('plans the campaign route (%s)', (id, productPath, demoHash, steps, note) => {
    expect(routes.find((route) => route.id === id)).toEqual({
      id,
      productPath,
      demoHash,
      steps,
      note,
      auth: 'tenant',
      fixture: 'campaign',
    });
    const shots = planShots(parseArgs(['--routes', id], credentials));
    expect(shots).toHaveLength(demoHash ? 8 : 4);
    expect(shots.every((shot) => !shot.skipped)).toBe(true);
    expect(shots.filter((shot) => shot.side === 'demo')).toHaveLength(demoHash ? 4 : 0);
    expect(planShots(parseArgs(['--routes', id], {})).filter((shot) => shot.skipped)).toHaveLength(
      4,
    );
    expect(routes.findIndex((route) => route.id === id)).toBeLessThan(
      routes.findIndex((route) => route.id === 'customers'),
    );
  });

  it.each([
    ['khach-nhap', '/khach-hang', '#/customers', '^Nhập', 'product'],
    ['khach-xuat', '/khach-hang', '#/customers', '^Xuất', 'product'],
    ['ho-so-nhan-zalo', '/khach-hang/0199f000-0000-7000-8000-00000000e101', null, null, 'product'],
    ['khach-tim-zalo', '/khach-hang', null, null, 'product'],
    ['ho-so-campaign', '/khach-hang/0199f000-0000-7000-8000-00000000e101', null, null, 'product'],
    ['ho-so-app-khach', '/khach-hang/0199f000-0000-7000-8000-00000000e101', null, null, 'product'],
    [
      'ho-so-app-khach-ma',
      '/khach-hang/0199f000-0000-7000-8000-00000000e101',
      null,
      null,
      'product',
    ],
    [
      'ho-so-app-khach-xem-ma',
      '/khach-hang/0199f000-0000-7000-8000-00000000e101',
      null,
      null,
      'product',
    ],
    ['ho-so-don-thu', '/khach-hang/0199f000-0000-7000-8000-00000000e101', null, null, 'product'],
    ['ho-so-tao-don', '/khach-hang/0199f000-0000-7000-8000-00000000e101', null, null, 'product'],
    ['ho-so-thu-tien', '/khach-hang/0199f000-0000-7000-8000-00000000e101', null, null, 'product'],
    ['ho-so-lieu-trinh', '/khach-hang/0199f000-0000-7000-8000-00000000e101', null, null, 'product'],
    [
      'ho-so-lieu-trinh-trong',
      '/khach-hang/0199f000-0000-7000-8000-00000000e102',
      null,
      null,
      'product',
    ],
    [
      'ho-so-lieu-trinh-loi',
      '/khach-hang/0199f000-0000-7000-8000-00000000e103',
      null,
      null,
      'product',
    ],
    ['khach-dang-no', '/khach-hang', null, null, 'product'],
  ] as const)('plans the customer route (%s)', (id, productPath, demoHash, _name, side) => {
    const route = routes.find((item) => item.id === id);
    expect(route).toMatchObject({
      id,
      productPath,
      demoHash,
      auth: 'tenant',
      fixture: 'customers',
    });
    expect(route?.steps?.every((step) => step.side === side)).toBe(true);
    const shots = planShots(parseArgs(['--routes', id], credentials));
    expect(shots).toHaveLength(demoHash ? 8 : 4);
    expect(shots.every((shot) => !shot.skipped)).toBe(true);
    expect(routes.findIndex((item) => item.id === id)).toBeLessThan(
      routes.findIndex((item) => item.id === 'customers'),
    );
  });

  it('plans platform health shots without credentials on the platform host', () => {
    expect(routes.find((route) => route.id === 'quan-tri-kenh-zalo')).toMatchObject({
      productPath: '/quan-tri/kenh-zalo',
      demoHash: '#/admin',
      auth: 'none',
      host: 'platform',
      fixture: 'platform',
      steps: [],
      note: 'dữ liệu giả; demo gộp tenant và sức khỏe phiên trong một trang',
    });
    const shots = planShots(parseArgs(['--routes', 'quan-tri-kenh-zalo', '--require-auth'], {}));
    expect(shots).toHaveLength(8);
    expect(shots.every((shot) => !shot.skipped)).toBe(true);
    expect(shots.filter((shot) => shot.side === 'demo')).toHaveLength(4);

    expect(routes.find((route) => route.id === 'quan-tri-kenh-zalo-tenant')).toMatchObject({
      productPath: '/quan-tri/kenh-zalo/0199f000-0000-7000-8000-00000000e101',
      demoHash: null,
      auth: 'none',
      host: 'platform',
      fixture: 'platform',
      steps: [],
      note: 'không có trong demo; dữ liệu giả',
    });
    const detailShots = planShots(
      parseArgs(['--routes', 'quan-tri-kenh-zalo-tenant', '--require-auth'], {}),
    );
    expect(detailShots).toHaveLength(4);
    expect(detailShots.every((shot) => shot.side === 'product' && !shot.skipped)).toBe(true);
  });

  it('routes platform product captures through the admin host and resolver', async () => {
    const runner = await readFile(
      new URL('../../../scripts/ui-shots/run.mjs', import.meta.url),
      'utf8',
    );
    expect(runner).toContain('MAP admin.spa.localhost');
    expect(runner).toContain("route.host === 'platform'");
  });

  it('dismisses push onboarding only for product captures before creating the page', async () => {
    const runner = await readFile(
      new URL('../../../scripts/ui-shots/run.mjs', import.meta.url),
      'utf8',
    );
    const capture = runner.slice(
      runner.indexOf('async function capture('),
      runner.indexOf('\nfunction comparison('),
    );
    const onboardingKey = `globalThis.localStorage.setItem('${ONBOARDING_STORAGE_KEY}', 'later')`;
    const onboardingKeyOffset = capture.indexOf(onboardingKey);
    const onboardingInitOffset = capture.lastIndexOf(
      'await context.addInitScript(',
      onboardingKeyOffset,
    );
    const newPageOffset = capture.indexOf('context.newPage()');
    expect(onboardingKeyOffset).toBeGreaterThanOrEqual(0);
    expect(onboardingInitOffset).toBeGreaterThanOrEqual(0);
    expect(newPageOffset).toBeGreaterThanOrEqual(0);
    expect(onboardingInitOffset).toBeLessThan(newPageOffset);
    const productInit =
      capture.match(/^ {4}if \(shot\.side === 'product'\) \{\n([\s\S]*?)^ {4}\}/m)?.[1] ?? '';
    expect(productInit).toContain('await context.addInitScript(');
    expect(productInit).toContain(onboardingKey);
  });

  it.each([
    ['settings-branches', 2],
    ['settings-notifications', 4],
    ['settings-appearance', 5],
    ['settings-customer-data', 6],
    ['channel', 3],
    ['roles', 2],
  ] as const)('selects the matching demo tab for %s', (id, index) => {
    expect(routes.find((route) => route.id === id)?.steps).toEqual([
      { side: 'demo', selector: `.tabs button:nth-child(${index})` },
    ]);
  });

  it('filters routes, widths, modes and side and accepts an output directory', () => {
    const options = parseArgs(
      [
        '--routes',
        'login,inbox',
        '--widths',
        '390',
        '--modes',
        'dark',
        '--only',
        'demo',
        '--out',
        '.ui-shots/example',
      ],
      credentials,
    );
    expect(options.out).toBe('.ui-shots/example');
    expect(planShots(options).map((shot) => shot.file)).toEqual([
      'login/demo-390-dark.png',
      'inbox/demo-390-dark.png',
    ]);
  });

  it('names an unknown route in the error', () => {
    expect(() => parseArgs(['--routes', 'unknown-route'], {})).toThrow('unknown-route');
  });

  it.each([
    {},
    { UI_SHOTS_EMAIL: credentials.UI_SHOTS_EMAIL },
    { UI_SHOTS_PASSWORD: credentials.UI_SHOTS_PASSWORD },
  ])('skips tenant product shots without complete credentials: %j', (env) => {
    const shots = planShots(parseArgs([], env));
    const publicRouteIds = new Set(
      routes.filter((route) => route.auth === 'none').map(({ id }) => id),
    );
    expect(shots.filter((shot) => publicRouteIds.has(shot.id)).every((shot) => !shot.skipped)).toBe(
      true,
    );
    expect(
      shots
        .filter((shot) => shot.side === 'product' && !publicRouteIds.has(shot.id))
        .every((shot) => shot.skipped === 'missing credentials'),
    ).toBe(true);
    expect(shots.filter((shot) => shot.side === 'demo').every((shot) => !shot.skipped)).toBe(true);
  });

  it('requires credentials only for selected authenticated product shots', () => {
    expect(() => planShots(parseArgs(['--require-auth'], {}))).toThrow('missing credentials');
    expect(() => planShots(parseArgs(['--routes', 'login', '--require-auth'], {}))).not.toThrow();
    expect(() => planShots(parseArgs(['--only', 'demo', '--require-auth'], {}))).not.toThrow();
  });

  it('never returns or echoes a password, even in invalid arguments', () => {
    expect(JSON.stringify(parseArgs([], credentials))).not.toContain(credentials.UI_SHOTS_PASSWORD);
    expect(JSON.stringify(planShots(parseArgs([], credentials)))).not.toContain(
      credentials.UI_SHOTS_PASSWORD,
    );
    for (const args of [
      ['--routes', credentials.UI_SHOTS_PASSWORD],
      ['--only', credentials.UI_SHOTS_PASSWORD],
      ['--widths', credentials.UI_SHOTS_PASSWORD],
      ['--modes', credentials.UI_SHOTS_PASSWORD],
      ['--out', `.ui-shots/${credentials.UI_SHOTS_PASSWORD}`],
    ]) {
      expect(() => parseArgs(args, credentials)).toThrow();
      try {
        parseArgs(args, credentials);
      } catch (error) {
        expect(String(error)).not.toContain(credentials.UI_SHOTS_PASSWORD);
      }
    }
  });

  it.each([
    ['--widths', '0'],
    ['--widths', '390.5'],
    ['--modes', 'system'],
    ['--only', 'both'],
    ['--routes'],
    ['--wat'],
  ])('rejects invalid arguments: %j', (...args) => {
    expect(() => parseArgs(args, {})).toThrow();
  });

  describe('portal settings routes', () => {
    const ids = [
      'cai-dat-app-khach',
      'cai-dat-app-khach-mot-co-so',
      'cai-dat-app-khach-trong',
      'cai-dat-app-khach-loi',
    ].join(',');
    it('plans 16 product shots with credentials', () => {
      const shots = planShots(parseArgs(['--routes', ids, '--only', 'product'], credentials));
      expect(shots).toHaveLength(16);
      expect(shots.every((shot) => shot.side === 'product' && !shot.skipped)).toBe(true);
    });
    it('requires credentials with --require-auth', () => {
      expect(() => planShots(parseArgs(['--routes', ids, '--require-auth'], {}))).toThrow(
        'missing credentials',
      );
    });
  });
});
