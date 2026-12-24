// @vitest-environment node
import { readFile } from 'node:fs/promises';
import { meResponseSchema } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  APPOINTMENTS_FIXTURE_DATE,
  APPOINTMENTS_FIXTURE_PATTERNS,
  appointmentsFixture,
} from './ui-shots-appointments-fixtures.mjs';
import {
  CUSTOMER_FIXTURE_ID,
  CUSTOMER_FIXTURE_PATTERNS,
  customersFixture,
} from './ui-shots-customers-fixtures.mjs';
import { WALK_IN_FIXTURE_PATTERNS, walkInFixture } from './ui-shots-walk-in-fixtures.mjs';

const id = (suffix: string) => `0199f000-0000-7000-8000-00000000${suffix}`;
const branchId = id('e901');
const paths = {
  me: '/api/me',
  services: `/api/branches/${branchId}/services`,
  resources: `/api/branches/${branchId}/resources`,
  availability: `/api/appointments/availability?branchId=${branchId}&serviceId=${id('ed03')}&date=${APPOINTMENTS_FIXTURE_DATE}`,
  packages: `/api/customers/${CUSTOMER_FIXTURE_ID}/packages`,
  customer: `/api/customers/${CUSTOMER_FIXTURE_ID}`,
  customers: '/api/customers',
};
const get = (path: string) => walkInFixture(path, 'GET');

type Services = {
  items: {
    enabled: boolean;
    service: { id: string; name: string; resourceKind: string | null };
  }[];
};
type Packages = {
  items: { status: string; branchId: string | null; items: { serviceId: string }[] }[];
};

describe('ui-shots walk-in fixture', () => {
  it('covers the customer, appointment and own-profile requests', () => {
    expect(WALK_IN_FIXTURE_PATTERNS).toEqual([
      ...CUSTOMER_FIXTURE_PATTERNS,
      ...APPOINTMENTS_FIXTURE_PATTERNS,
      '**/api/me',
    ]);
  });

  it('refuses every write', () => {
    const refused = { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
    expect(walkInFixture(`${paths.customer}/walk-in`, 'POST')).toEqual(refused);
    // The customers fixture answers this one; the walk-in fixture must not.
    expect(walkInFixture(`${paths.customer}/portal/code`, 'POST')).toEqual(refused);
    expect(walkInFixture(paths.me, 'PATCH')).toEqual(refused);
  });

  it('serves a manager of one branch with exactly the permissions the dialog reads', () => {
    const me = meResponseSchema.parse(get(paths.me).body);
    expect(me).toMatchObject({
      user: { fullName: 'Quản lý mẫu', email: null, phoneMasked: null },
      isOwner: false,
      memberships: [],
      branches: [{ id: branchId, name: 'Cơ sở mẫu' }],
    });
    expect(me.branches).toHaveLength(1);
    expect(Object.keys(me.permissions).sort()).toEqual([
      'appointment.approve',
      'appointment.create',
      'appointment.view',
      'booking.settings',
      'customer.package',
      'customer.view',
    ]);
    for (const scope of Object.values(me.permissions)) expect(scope).toMatchObject({ all: true });
  });

  it('offers the services of the sample packages next to the appointment services', () => {
    const { items } = get(paths.services).body as Services;
    const base = appointmentsFixture(paths.services, 'GET')?.body as Services;
    expect(items.slice(0, base.items.length)).toEqual(base.items);
    expect(
      items.slice(base.items.length).map(({ enabled, service }) => ({
        enabled,
        id: service.id,
        name: service.name,
        resourceKind: service.resourceKind,
      })),
    ).toEqual([
      { enabled: true, id: id('ed02'), name: 'Điều trị nám', resourceKind: 'room' },
      { enabled: true, id: id('ed03'), name: 'Triệt lông nách', resourceKind: 'room' },
      { enabled: true, id: id('ed04'), name: 'Triệt lông chân', resourceKind: 'room' },
    ]);
  });

  it('adds who and which room is free now only when asked', () => {
    const plain = get(paths.availability);
    expect(plain).toEqual(appointmentsFixture(paths.availability, 'GET'));
    expect(plain.body).not.toHaveProperty('now');

    const { now, ...rest } = get(`${paths.availability}&includeNow=true`).body as {
      now: { performers: { userId: string }[] };
      performers: { userId: string }[];
    };
    expect(rest).toEqual(plain.body);
    expect(now).toMatchObject({
      startsAt: `${APPOINTMENTS_FIXTURE_DATE}T10:00:00+07:00`,
      refusal: null,
      performers: [
        { free: true, overlappable: false },
        { free: false, overlappable: true },
      ],
      freeResourceIds: [id('a571')],
    });
    expect(now.performers.map(({ userId }) => userId)).toEqual(
      rest.performers.map(({ userId }) => userId),
    );
  });

  it('keeps the error of an availability request without a date', () => {
    expect(get('/api/appointments/availability?includeNow=true')).toEqual({
      status: 404,
      body: { code: 'UI_SHOTS_NOT_FOUND' },
    });
  });

  it('has an active package usable at the branch, so a package line can be chosen', () => {
    const offered = new Set(
      (get(paths.services).body as Services).items.map(({ service }) => service.id),
    );
    const usable = (get(paths.packages).body as Packages).items.filter(
      (one) =>
        one.status === 'active' &&
        (one.branchId === null || one.branchId === branchId) &&
        one.items.some(({ serviceId }) => offered.has(serviceId)),
    );
    expect(usable.length).toBeGreaterThan(0);
  });

  it('delegates the rest and answers 404 for an unknown path', () => {
    expect(get(paths.customer)).toEqual(customersFixture(paths.customer, 'GET'));
    expect(get(paths.resources)).toEqual(appointmentsFixture(paths.resources, 'GET'));
    expect(get('/api/unknown')).toEqual({ status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } });
  });

  it('carries no full phone number', () => {
    const bodies = [...Object.values(paths), `${paths.availability}&includeNow=true`].map(
      (path) => {
        const result = get(path);
        expect(result.status).toBe(200);
        return result.body;
      },
    );
    expect(JSON.stringify(bodies)).not.toMatch(/(\+84|\b0)\d{9}\b/);
  });

  it('is registered in the screenshot runner', async () => {
    const runner = await readFile(
      new URL('../../../scripts/ui-shots/run.mjs', import.meta.url),
      'utf8',
    );
    expect(runner).toContain('patterns: WALK_IN_FIXTURE_PATTERNS');
    expect(runner).toContain('walkInFixture(url.pathname + url.search, method)');
  });
});
