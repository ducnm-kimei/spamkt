// S30-03b: pure helpers of the walk-in dialog.
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import {
  buildWalkInBody,
  walkInBranches,
  walkInErrorKey,
  walkInLines,
} from '../lib/appointments/walk-in';
import type { Me } from '../lib/auth/use-me';
import { messages } from '../lib/i18n';
import type { CustomerPackage } from '../lib/packages/model';
import { ownerMe, uid } from './helpers/api-harness';

const A = uid(2);
const B = uid(3);
type Scope = Me['permissions'][string];
const scope = (part: Partial<Scope> = {}): Scope => ({
  all: false,
  branchIds: [],
  assigned: false,
  own: false,
  ...part,
});
const ALL = scope({ all: true });
const FULL = { 'customer.view': ALL, 'appointment.create': ALL, 'appointment.approve': ALL };
const branchIds = (permissions: Me['permissions']) =>
  walkInBranches({ ...ownerMe, memberships: [], permissions }).map((branch) => branch.id);

describe('walkInBranches', () => {
  it('returns every branch when all three permissions cover all', () => {
    expect(branchIds(FULL)).toEqual([A, B]);
  });

  it.each(Object.keys(FULL))('is empty without %s', (missing) => {
    const rest = Object.fromEntries(Object.entries(FULL).filter(([key]) => key !== missing));
    expect(branchIds(rest)).toEqual([]);
  });

  it.each([
    ['create on A and B, approve on B', scope({ branchIds: [A, B] }), scope({ branchIds: [B] }), B],
    ['create assigned, approve on A', scope({ assigned: true }), scope({ branchIds: [A] }), A],
    ['create own, approve on A', scope({ own: true }), scope({ branchIds: [A] }), A],
  ])('%s', (_name, create, approve, expected) => {
    expect(
      branchIds({ ...FULL, 'appointment.create': create, 'appointment.approve': approve }),
    ).toEqual([expected]);
  });

  it('is empty when the approve scope is present but empty', () => {
    expect(branchIds({ ...FULL, 'appointment.approve': scope() })).toEqual([]);
  });
});

const SERVICE = uid(20);
const OTHER_SERVICE = uid(21);
const item = (id: number, remaining: number | null = 4, serviceId = SERVICE) => ({
  id: uid(id),
  serviceId,
  serviceName: 'Chăm sóc da',
  sessionsIncluded: remaining === null ? null : 10,
  used: remaining === null ? 0 : 10 - remaining,
  remaining,
  priceVnd: null,
});
const pkg = (id: number, over: Partial<CustomerPackage> = {}): CustomerPackage => ({
  id: uid(id),
  title: `Gói ${id}`,
  branchId: null,
  branchName: null,
  cancelReason: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  createdBy: uid(1),
  createdByName: null,
  displayStatus: 'active',
  status: 'active',
  expiresOn: null,
  internalNote: null,
  items: [item(id + 1000)],
  kind: 'sessions',
  nearEmpty: false,
  referencePriceVnd: null,
  remainingSessions: 4,
  totalSessions: 10,
  usedSessions: 6,
  validDays: null,
  version: 1,
  ...over,
});
const lines = (...packages: CustomerPackage[]) => walkInLines(packages, A, new Set([SERVICE]));
const ids = (...packages: CustomerPackage[]) => lines(...packages).map((line) => line.itemId);

describe('walkInLines', () => {
  it('is empty without packages', () => {
    expect(lines()).toEqual([]);
  });

  it.each(['cancelled', 'expired', 'completed'] as const)('drops a %s package', (status) => {
    expect(lines(pkg(1, { status, displayStatus: status }))).toEqual([]);
  });

  it('drops a used up line and keeps the item order of a nearly empty package', () => {
    const items = [item(12), item(10, 0), item(11, 1)];
    expect(ids(pkg(1, { displayStatus: 'near_empty', items }))).toEqual([uid(12), uid(11)]);
  });

  it('keeps a line without a session cap', () => {
    expect(
      lines(pkg(1, { kind: 'time', expiresOn: '2027-03-31', items: [item(10, null)] })),
    ).toEqual([
      {
        itemId: uid(10),
        packageTitle: 'Gói 1',
        serviceId: SERVICE,
        serviceName: 'Chăm sóc da',
        remaining: null,
        expiresOn: '2027-03-31',
        blocked: null,
        branchName: null,
      },
    ]);
  });

  it('sorts by expiry, no expiry last', () => {
    const sorted = lines(
      pkg(1),
      pkg(2, { expiresOn: '2027-03-01' }),
      pkg(3, { expiresOn: '2027-01-01' }),
    );
    expect(sorted.map((line) => line.expiresOn)).toEqual(['2027-01-01', '2027-03-01', null]);
  });

  it.each([null, '2027-01-01'])('puts the older package first on the same expiry %s', (day) => {
    const newer = pkg(1, { expiresOn: day, createdAt: '2026-12-02T00:00:00.000Z' });
    const older = pkg(2, { expiresOn: day });
    expect(ids(newer, older)).toEqual([uid(1002), uid(1001)]);
  });

  it('puts a package of another branch last, blocked', () => {
    const other = pkg(1, { branchId: B, branchName: 'Cơ sở Q3', expiresOn: '2027-01-01' });
    const [first, last] = lines(other, pkg(2, { branchId: A }));
    expect(first).toMatchObject({ itemId: uid(1002), blocked: null });
    expect(last).toMatchObject({ itemId: uid(1001), blocked: 'branch', branchName: 'Cơ sở Q3' });
  });

  it('blocks a service the branch does not offer', () => {
    const result = lines(pkg(1, { items: [item(10, 4, OTHER_SERVICE), item(11)] }));
    expect(result.map((line) => [line.itemId, line.blocked])).toEqual([
      [uid(11), null],
      [uid(10), 'service'],
    ]);
  });
});

describe('buildWalkInBody', () => {
  it('omits everything that was not chosen', () => {
    const body = buildWalkInBody({
      branchId: A,
      serviceId: SERVICE,
      itemId: '',
      performerUserId: '',
      resourceId: '',
      finish: 'start',
    });
    expect(body).toStrictEqual({ branchId: A, serviceId: SERVICE, finish: 'start' });
  });

  it('sends exactly the chosen fields', () => {
    const body = buildWalkInBody({
      branchId: A,
      serviceId: SERVICE,
      itemId: uid(10),
      performerUserId: uid(4),
      resourceId: uid(5),
      finish: 'complete',
    });
    expect(body).toStrictEqual({
      branchId: A,
      serviceId: SERVICE,
      customerPackageItemId: uid(10),
      performerUserId: uid(4),
      resourceId: uid(5),
      finish: 'complete',
    });
  });
});

describe('walkInErrorKey', () => {
  const api = (status: number, code: ApiError['code']) => new ApiError(status, null, 'r', code);
  it.each([
    [new TypeError(), 'unknown'],
    [api(500, 'INTERNAL_ERROR'), 'unknown'],
    [api(503, 'SLOT_TAKEN'), 'unknown'],
    [api(302, 'INTERNAL_ERROR'), 'unknown'],
    [api(403, 'PORTAL_DISABLED'), 'portalDisabled'],
    [api(403, 'FORBIDDEN'), 'forbidden'],
    [api(404, 'NOT_FOUND'), 'notFound'],
    [api(409, 'SLOT_TAKEN'), 'slotTaken'],
    [api(422, 'OUTSIDE_OPENING_HOURS'), 'outsideHours'],
    [api(422, 'PERFORMER_OFF_SHIFT'), 'offShift'],
    [api(422, 'PERFORMER_NOT_QUALIFIED'), 'performerNotQualified'],
    [api(422, 'RESOURCE_REQUIRED'), 'noResource'],
    [api(422, 'OVERLAP_OVERRIDE_DISABLED'), 'overrideDisabled'],
    [api(409, 'IDEMPOTENCY_KEY_REUSED'), 'keyReused'],
    [api(409, 'PACKAGE_NOT_ACTIVE'), 'packageNotActive'],
    [api(409, 'PACKAGE_EXHAUSTED'), 'packageExhausted'],
    [api(422, 'BRANCH_UNAVAILABLE'), 'packageBranch'],
    [api(422, 'SERVICE_NOT_FOUND'), 'serviceUnavailable'],
    [api(400, 'BAD_REQUEST'), 'generic'],
  ] as const)('%s is %s', (error, key) => {
    expect(walkInErrorKey(error)).toBe(key);
    expect(messages.appointments.walkIn.errors[key]).toBeTruthy();
  });
});
