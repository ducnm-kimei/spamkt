// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { BOOKING_FIXTURE_TOKEN, INBOX_FIXTURE_CONVERSATION_ID } from './ui-shots-fixtures.mjs';
import {
  APPOINTMENT_FIXTURE_ID,
  APPOINTMENTS_FIXTURE_DATE,
} from './ui-shots-appointments-fixtures.mjs';
import { parseArgs, planShots, routes } from './ui-shots-plan.mjs';

const credentials = { UI_SHOTS_EMAIL: 'owner@example.test', UI_SHOTS_PASSWORD: 'fake-secret-42' };

describe('ui-shots planner', () => {
  it('plans the complete default matrix with deterministic unique filenames', () => {
    const options = parseArgs([], credentials);
    const shots = planShots(options);
    expect(shots).toHaveLength(188); // Previous 148 + five appointment routes × 2 widths × 2 modes × 2 sides.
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
    for (const route of routes) {
      expect(() => new URL(route.productPath, 'http://product.test')).not.toThrow();
      if (
        ![
          'inbox-data',
          'inbox-thread',
          'inbox-panel',
          'dat-lich',
          'lich-hen-ngay',
          'lich-hen-tuan',
          'lich-hen-cho-duyet',
          'lich-hen-chi-tiet',
          'lich-hen-form',
        ].includes(route.id)
      ) {
        expect(route.fixture).toBeUndefined();
      }
      for (const step of route.steps ?? []) {
        expect(['product', 'demo', 'both']).toContain(step.side);
      }
    }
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
    expect(routes.filter((route) => route.id.startsWith('lich-hen-'))).toHaveLength(5);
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
});
