// S5-16a: the S5 routes (shift templates, shifts, time-off, swaps, today, dashboard, report) called
// with REAL branch, user and request ids, four cases per route (permissions.md §7.4, §8):
// right permission in scope -> OK; missing functional permission -> 403; in permission but out of
// scope -> 404; resource of another tenant -> 404 with the body of a missing id.
// Grants and expectations are written by hand here; route metadata only lists the mounted routes.
import { problemSchema, utcMsToLocal } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send, type Reply } from '../support/http.js';
import { discover } from '../support/permission-driver.js';
import {
  addBranch,
  addRoleHolder,
  addRoleWithGrants,
  addStaff,
  buildWorld,
  type World,
} from '../support/permission-world.js';
import { codeOf, bindHost, json, openSession, startServer } from '../support/session-http.js';
import {
  addDays,
  isShiftRoute,
  planDays,
  missingRows,
  SHIFT_ROUTE_TABLE,
  staleRows,
} from '../support/shift-route-specs.js';

const server = await startServer();
const mounted = discover(server.app);
const rows = mounted.filter(isShiftRoute);

type Key =
  | 'owner'
  | 'mgrQ1'
  | 'mgrQ3'
  | 'techA'
  | 'techB'
  | 'techQ3'
  | 'viewer'
  | 'none'
  | 'todayUser'
  | 'apptOnly'
  | 'foreign'
  | 'foreignReg';
interface Who {
  readonly userId: string;
  readonly token: string;
}
let world: World;
let q1: string;
let q3: string;
const who = {} as Record<Key, Who>;
const templates = {} as Record<'q1' | 'q3', string>;

const forbidden403 = '403 PERMISSION_DENIED';
const notFound404 = '404 NOT_FOUND';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const B = '/branches/:branchId';

const todayVn = utcMsToLocal(Date.now()).date;
const dayStamp = (days: number) => addDays(todayVn, days);
// A fixed Monday block (monday, monday + 7: what copy-week writes); free days start after it.
const plan = planDays(todayVn);
let dayCounter = plan.firstFree;
const nextDay = () => dayStamp(dayCounter++);

function hit(key: Key, method: string, url: string, body?: unknown): Promise<Reply> {
  const tenant = key === 'foreign' || key === 'foreignReg' ? world.b : world.a;
  return send(server.port, method, `${tenant.host}:${server.port}`, url, {
    body: body === undefined ? null : JSON.stringify(body),
    lines: [['authorization', `Bearer ${who[key].token}`]],
  });
}
// A problem body without the fields that differ per request (instance, requestId).
const shape = (r: Reply) => {
  const p = problemSchema.parse(json(r.text));
  return { type: p.type, title: p.title, status: p.status, code: p.code, detail: p.detail };
};
const missingUrl = (url: string) => url.replace(UUID, () => uuid());

async function addPerformer(branchId: string, userId: string) {
  await withTenant(world.a.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${world.a.tenantId}::uuid, ${branchId}::uuid, ${userId}::uuid)`),
  );
}
async function holder(key: Key, roleId: string, loc: 'q1' | 'q3', performer?: string) {
  const userId = await addRoleHolder(world.a, roleId, loc);
  if (performer !== undefined) await addPerformer(performer, userId);
  who[key] = { userId, token: (await openSession(world.a.tenantId, userId)).token };
}

const segments = [{ startsLocal: '09:00', endsLocal: '12:00' }];
async function newTemplate(branch = q1): Promise<string> {
  const r = await hit('owner', 'POST', `/branches/${branch}/shift-templates`, {
    name: `Matrix ${uuid().slice(-8)}`,
    segments,
  });
  expect(r.status, r.text).toBe(201);
  return String(json(r.text).id);
}
async function putShift(userKey: Key, date: string, branch = q1, template = templates.q1) {
  const r = await hit('owner', 'PUT', `/branches/${branch}/shifts/${who[userKey].userId}/${date}`, {
    version: 0,
    templateIds: [template],
  });
  expect(r.status, r.text).toBe(200);
}
async function newTimeOff(key: Key, branch = q1): Promise<string> {
  const date = nextDay();
  const r = await hit(key, 'POST', `/branches/${branch}/time-off`, {
    allDay: true,
    fromDate: date,
    toDate: date,
  });
  expect(r.status, r.text).toBe(201);
  return String(json(r.text).id);
}
async function newSwap(key: Key, branch = q1): Promise<string> {
  const [source, target] = [nextDay(), nextDay()];
  const template = branch === q3 ? templates.q3 : templates.q1;
  await putShift(key, source, branch, template);
  const r = await hit(key, 'POST', `/branches/${branch}/shift-swaps`, {
    sourceWorkDate: source,
    targetWorkDate: target,
    targetTemplateId: template,
  });
  expect(r.status, r.text).toBe(201);
  return String(json(r.text).id);
}

interface Case {
  /** Holders of other permissions: the functional gate answers 403. */
  readonly forbidden: readonly Key[];
  /** Holders of the permission without scope over the target: 404, like a missing id. */
  readonly out: readonly Key[];
  readonly ok: { readonly actor: Key; readonly status: number };
  /** Whether another tenant's user gets 404 (false: the route has no id of a record). */
  readonly foreign?: false;
  /** The other tenant's actor; default: its owner. Use one holding the permission to prove isolation. */
  readonly foreignActor?: Key;
  readonly check?: (reply: Reply) => void;
  /** A fresh target in Q1; the ok call runs last because it may change it. */
  readonly target: () => Promise<{ url: string; body?: unknown }>;
}
const manageOnly: Key[] = ['none', 'viewer'];
const decideForbidden: Key[] = ['none', 'viewer', 'techA'];
const range = () => `from=${dayStamp(5)}&to=${dayStamp(40)}`;
const decision = (base: 'time-off' | 'shift-swaps', make: (k: Key) => Promise<string>) => {
  const fresh = async (verb: '' | '/approve' | '/reject') => {
    const id = await make('techA');
    const body =
      verb === ''
        ? undefined
        : verb === '/approve'
          ? { version: 1 }
          : { version: 1, reason: 'Matrix' };
    return { url: `/branches/${q1}/${base}/${id}${verb}`, ...(body ? { body } : {}) };
  };
  return {
    [`GET ${B}/${base}/:id`]: {
      forbidden: decideForbidden,
      out: ['mgrQ3'],
      ok: { actor: 'mgrQ1', status: 200 },
      target: () => fresh(''),
    },
    [`POST ${B}/${base}/:id/approve`]: {
      forbidden: decideForbidden,
      out: ['mgrQ3'],
      ok: { actor: 'mgrQ1', status: 200 },
      target: () => fresh('/approve'),
    },
    [`POST ${B}/${base}/:id/reject`]: {
      forbidden: decideForbidden,
      out: ['mgrQ3'],
      ok: { actor: 'mgrQ1', status: 200 },
      target: () => fresh('/reject'),
    },
  } satisfies Record<string, Case>;
};
const requestCases = (
  base: 'time-off' | 'shift-swaps',
  make: (k: Key) => Promise<string>,
  create: () => Promise<{ url: string; body: unknown }>,
): Record<string, Case> => ({
  [`POST ${B}/${base}`]: {
    forbidden: manageOnly,
    out: ['mgrQ3', 'techQ3'],
    ...(base === 'shift-swaps' ? { foreignActor: 'foreignReg' as const } : {}),
    ok: { actor: 'techA', status: 201 },
    target: create,
  },
  [`GET ${B}/${base}`]: {
    forbidden: manageOnly,
    out: ['mgrQ3', 'techQ3'],
    ok: { actor: 'techA', status: 200 },
    target: async () => ({ url: `/branches/${q1}/${base}?${range()}` }),
  },
  [`POST ${B}/${base}/:id/cancel`]: {
    forbidden: manageOnly,
    out: ['techB', 'mgrQ3', 'techQ3'],
    // Holds shift.register in its own tenant: the 404 is isolation, not the functional gate.
    foreignActor: 'foreignReg',
    ok: { actor: 'techA', status: 200 },
    target: async () => ({
      url: `/branches/${q1}/${base}/${await make('techA')}/cancel`,
      body: { version: 1 },
    }),
  },
  ...decision(base, make),
});

const CASES: Record<string, Case> = {
  [`GET ${B}/shift-templates`]: {
    forbidden: ['none'],
    out: ['mgrQ3'],
    ok: { actor: 'viewer', status: 200 },
    target: async () => ({ url: `/branches/${q1}/shift-templates` }),
  },
  [`POST ${B}/shift-templates`]: {
    forbidden: manageOnly,
    out: ['mgrQ3'],
    ok: { actor: 'mgrQ1', status: 201 },
    target: async () => ({
      url: `/branches/${q1}/shift-templates`,
      body: { name: `Matrix ${uuid().slice(-8)}`, segments },
    }),
  },
  [`PUT ${B}/shift-templates/:id`]: {
    forbidden: manageOnly,
    out: ['mgrQ3'],
    ok: { actor: 'mgrQ1', status: 200 },
    target: async () => ({
      url: `/branches/${q1}/shift-templates/${await newTemplate()}`,
      body: {
        version: 1,
        name: `Matrix ${uuid().slice(-8)}`,
        status: 'active',
        segments: [{ startsLocal: '13:00', endsLocal: '17:00' }],
      },
    }),
  },
  [`POST ${B}/shift-templates/suggested`]: {
    forbidden: manageOnly,
    // Neither manager covers a branch made for this case; only the owner (all) does.
    out: ['mgrQ1', 'mgrQ3'],
    ok: { actor: 'owner', status: 201 },
    target: async () => ({
      url: `/branches/${await addBranch(world.a)}/shift-templates/suggested`,
    }),
  },
  [`GET ${B}/shifts`]: {
    forbidden: ['none'],
    out: ['mgrQ3'],
    // `own` scope: the technician sees only the own rows, never the colleague's.
    ok: { actor: 'techA', status: 200 },
    check: (reply) => {
      const items = json(reply.text).items as { userId: string }[];
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) expect(item.userId).toBe(who.techA.userId);
    },
    target: async () => ({ url: `/branches/${q1}/shifts?${range()}` }),
  },
  [`PUT ${B}/shifts/:userId/:workDate`]: {
    forbidden: manageOnly,
    out: ['mgrQ3'],
    ok: { actor: 'mgrQ1', status: 200 },
    target: async () => ({
      url: `/branches/${q1}/shifts/${who.techA.userId}/${nextDay()}`,
      body: { version: 0, templateIds: [templates.q1] },
    }),
  },
  [`POST ${B}/shifts/copy-week`]: {
    forbidden: manageOnly,
    out: ['mgrQ3'],
    ok: { actor: 'mgrQ1', status: 200 },
    target: async () => {
      const monday = plan.monday;
      await putShift('techA', monday);
      return {
        url: `/branches/${q1}/shifts/copy-week`,
        body: { sourceWeekStart: monday, repeatWeeks: 1, userId: who.techA.userId },
      };
    },
  },
  [`PUT ${B}/shifts/bulk`]: {
    forbidden: manageOnly,
    out: ['mgrQ3'],
    ok: { actor: 'mgrQ1', status: 200 },
    target: async () => ({
      url: `/branches/${q1}/shifts/bulk`,
      body: { userIds: [who.techA.userId], dates: [nextDay()], templateIds: [templates.q1] },
    }),
  },
  ...requestCases(
    'time-off',
    (k) => newTimeOff(k),
    async () => {
      const date = nextDay();
      return {
        url: `/branches/${q1}/time-off`,
        body: { allDay: true, fromDate: date, toDate: date },
      };
    },
  ),
  ...requestCases(
    'shift-swaps',
    (k) => newSwap(k),
    async () => {
      const [source, target] = [nextDay(), nextDay()];
      await putShift('techA', source);
      return {
        url: `/branches/${q1}/shift-swaps`,
        body: { sourceWorkDate: source, targetWorkDate: target, targetTemplateId: templates.q1 },
      };
    },
  ),
  'GET /me/today': {
    forbidden: ['apptOnly', 'viewer', 'none'],
    out: [],
    foreign: false,
    ok: { actor: 'todayUser', status: 200 },
    target: async () => ({ url: '/me/today' }),
  },
  // S16-08a: own schedule needs shift.view; the reply is only the caller's own rows.
  'GET /me/schedule': {
    forbidden: ['apptOnly', 'none'],
    out: [],
    foreign: false,
    ok: { actor: 'todayUser', status: 200 },
    target: async () => ({ url: `/me/schedule?${range()}` }),
  },
  'GET /dashboard': {
    forbidden: [],
    out: [],
    foreign: false,
    // No S5 permission, no shift card: 200, never 403 (only the customer card may appear).
    ok: { actor: 'none', status: 200 },
    check: (reply) =>
      expect(
        Object.keys(json(reply.text).cards as object).filter((k) => k !== 'newCustomers7d'),
      ).toEqual([]),
    target: async () => ({ url: '/dashboard' }),
  },
  'GET /reports/appointments': {
    forbidden: ['none', 'techA', 'viewer'],
    out: [],
    foreign: false,
    ok: { actor: 'mgrQ1', status: 200 },
    target: async () => ({ url: `/reports/appointments?branchIds=${q1}&${range()}` }),
  },
};

beforeAll(async () => {
  world = await buildWorld(bindHost);
  [q1, q3] = [world.a.q1, world.a.q3];
  const manager = await addRoleWithGrants(world.a, [
    { permission: 'shift.manage', scope: 'branch' },
    { permission: 'shift.view', scope: 'branch' },
    { permission: 'shift.register', scope: 'own' },
    { permission: 'appointment.approve', scope: 'branch' },
    { permission: 'report.view', scope: 'branch' },
  ]);
  const technician = await addRoleWithGrants(world.a, [
    { permission: 'shift.view', scope: 'own' },
    { permission: 'shift.register', scope: 'own' },
  ]);
  const viewer = await addRoleWithGrants(world.a, [{ permission: 'shift.view', scope: 'branch' }]);
  const noShift = await addRoleWithGrants(world.a, [
    { permission: 'customer.view', scope: 'assigned' },
  ]);
  const today = await addRoleWithGrants(world.a, [
    { permission: 'appointment.view', scope: 'own' },
    { permission: 'shift.view', scope: 'own' },
  ]);
  const apptOnly = await addRoleWithGrants(world.a, [
    { permission: 'appointment.view', scope: 'own' },
  ]);

  const owner = await addStaff(world.a, [{ loc: 'chain', role: 'owner' }]);
  who.owner = { userId: owner, token: (await openSession(world.a.tenantId, owner)).token };
  const foreign = await addStaff(world.b, [{ loc: 'chain', role: 'owner' }]);
  who.foreign = { userId: foreign, token: (await openSession(world.b.tenantId, foreign)).token };
  const regB = await addRoleWithGrants(world.b, [{ permission: 'shift.register', scope: 'own' }]);
  const regUser = await addRoleHolder(world.b, regB, 'q1');
  who.foreignReg = { userId: regUser, token: (await openSession(world.b.tenantId, regUser)).token };
  await holder('mgrQ1', manager, 'q1', q1);
  await holder('mgrQ3', manager, 'q3');
  await holder('techA', technician, 'q1', q1);
  await holder('techB', technician, 'q1', q1);
  await holder('techQ3', technician, 'q3', q3);
  await holder('viewer', viewer, 'q1');
  await holder('none', noShift, 'q1');
  await holder('todayUser', today, 'q1');
  await holder('apptOnly', apptOnly, 'q1');

  templates.q1 = await newTemplate(q1);
  templates.q3 = await newTemplate(q3);
  // Two people with rows inside the list range: `own` must show only the caller's.
  await putShift('techA', dayStamp(6));
  await putShift('techB', dayStamp(7));
}, 180000);

afterAll(async () => {
  await server.app.close();
  await closeDatabase();
});

describe('S5 route coverage checker', () => {
  it('every mounted S5 route has a table row, a case, and every row is mounted', () => {
    expect(rows.length).toBeGreaterThan(0);
    expect(missingRows(mounted)).toEqual([]);
    expect(staleRows(mounted)).toEqual([]);
    expect(rows.length).toBe(Object.keys(SHIFT_ROUTE_TABLE).length);
    expect(Object.keys(CASES).sort()).toEqual(Object.keys(SHIFT_ROUTE_TABLE).sort());
  });
});

describe('four cases per S5 route', () => {
  for (const [route, c] of Object.entries(CASES)) {
    it(
      route,
      async () => {
        const [method] = route.split(' ') as [string];
        const t = await c.target();
        const missing = missingUrl(t.url);
        for (const key of c.forbidden)
          expect(codeOf(await hit(key, method, t.url, t.body)), `${key} lacks the permission`).toBe(
            forbidden403,
          );
        for (const key of c.out) {
          const reply = await hit(key, method, t.url, t.body);
          expect(codeOf(reply), `${key} is out of scope`).toBe(notFound404);
          // Same body as an id that does not exist.
          const gone = await hit(key, method, missing, t.body);
          expect(shape(reply)).toEqual(shape(gone));
        }
        if (c.foreign !== false) {
          const f = c.foreignActor ?? 'foreign';
          const reply = await hit(f, method, t.url, t.body);
          expect(codeOf(reply), 'another tenant').toBe(notFound404);
          expect(shape(reply)).toEqual(shape(await hit(f, method, missing, t.body)));
        }
        const ok = await hit(c.ok.actor, method, t.url, t.body);
        expect(ok.status, ok.text).toBe(c.ok.status);
        c.check?.(ok);
      },
      60000,
    );
  }
});

describe('scope and state rules', () => {
  it('a requester registers only for self; for another person the answer is 404', async () => {
    const date = nextDay();
    const other = await hit('techA', 'POST', `/branches/${q1}/time-off`, {
      allDay: true,
      fromDate: date,
      toDate: date,
      userId: who.techB.userId,
    });
    expect(codeOf(other)).toBe(notFound404);
    const own = await hit('techA', 'POST', `/branches/${q1}/time-off`, {
      allDay: true,
      fromDate: date,
      toDate: date,
      userId: who.techA.userId,
    });
    expect(own.status, own.text).toBe(201);
  });

  it('a manager of Q1 cannot decide the request of a person of Q3 (both URL forms)', async () => {
    for (const [base, make] of [
      ['time-off', newTimeOff],
      ['shift-swaps', newSwap],
    ] as const) {
      const id = await make('techQ3', q3);
      for (const verb of ['approve', 'reject'] as const) {
        const body = verb === 'approve' ? { version: 1 } : { version: 1, reason: 'Matrix' };
        for (const branch of [q3, q1])
          expect(
            codeOf(await hit('mgrQ1', 'POST', `/branches/${branch}/${base}/${id}/${verb}`, body)),
            `${base} ${verb} in ${branch === q3 ? 'Q3' : 'Q1'}`,
          ).toBe(notFound404);
      }
      expect(codeOf(await hit('mgrQ1', 'GET', `/branches/${q3}/${base}/${id}`))).toBe(notFound404);
    }
  });

  it('the requester cannot decide the own request, even with shift.manage', async () => {
    for (const [base, make] of [
      ['time-off', newTimeOff],
      ['shift-swaps', newSwap],
    ] as const) {
      const id = await make('mgrQ1');
      const url = `/branches/${q1}/${base}/${id}`;
      expect(codeOf(await hit('mgrQ1', 'POST', `${url}/approve`, { version: 1 }))).toBe(
        forbidden403,
      );
      expect(
        codeOf(await hit('mgrQ1', 'POST', `${url}/reject`, { version: 1, reason: 'Matrix' })),
      ).toBe(forbidden403);
      // Another manager of the branch can: the block is on the requester, not on the route.
      expect((await hit('owner', 'POST', `${url}/approve`, { version: 1 })).status).toBe(200);
    }
  });

  it('cancel: another person 404; own approved request 409 INVALID_TRANSITION', async () => {
    for (const [base, make] of [
      ['time-off', newTimeOff],
      ['shift-swaps', newSwap],
    ] as const) {
      const id = await make('techA');
      const url = `/branches/${q1}/${base}/${id}`;
      expect(codeOf(await hit('techB', 'POST', `${url}/cancel`, { version: 1 }))).toBe(notFound404);
      const approved = await hit('mgrQ1', 'POST', `${url}/approve`, { version: 1 });
      expect(approved.status).toBe(200);
      // The row moved on: use its current version so the status check, not the version, answers.
      const current = Number((json(approved.text).request as { version: number }).version);
      expect(codeOf(await hit('techA', 'POST', `${url}/cancel`, { version: current }))).toBe(
        '409 INVALID_TRANSITION',
      );
    }
  });

  it('a manager of Q3 gets 404 for shifts of Q1, with the body of a missing branch', async () => {
    const url = `/branches/${q1}/shifts?${range()}`;
    const reply = await hit('mgrQ3', 'GET', url);
    expect(codeOf(reply)).toBe(notFound404);
    expect(shape(reply)).toEqual(shape(await hit('mgrQ3', 'GET', missingUrl(url))));
    const put = await hit(
      'mgrQ3',
      'PUT',
      `/branches/${q1}/shifts/${who.techA.userId}/${nextDay()}`,
      {
        version: 0,
        templateIds: [templates.q1],
      },
    );
    expect(codeOf(put)).toBe(notFound404);
  });

  it('an empty branch answers 200 with empty lists, not 404', async () => {
    const empty = await addBranch(world.a);
    for (const path of [
      `shifts?${range()}`,
      'shift-templates',
      `time-off?${range()}`,
      `shift-swaps?${range()}`,
    ]) {
      const reply = await hit('owner', 'GET', `/branches/${empty}/${path}`);
      expect(reply.status, `${path} ${reply.text}`).toBe(200);
      expect(json(reply.text).items, path).toEqual([]);
    }
  });

  it('the report counts only the scope: Q3 manager and another tenant see no Q1 row', async () => {
    // The window holds Q1 shifts (techA and techB, set up in beforeAll).
    const url = `/reports/appointments?branchIds=${q1}&${range()}`;
    const branches = (r: Reply) =>
      (json(r.text).byBranch as { branchId: string }[]).map((b) => b.branchId);
    const control = await hit('mgrQ1', 'GET', url);
    expect(control.status, control.text).toBe(200);
    expect(branches(control)).toContain(q1);
    const reply = await hit('mgrQ3', 'GET', url);
    expect(reply.status, reply.text).toBe(200);
    expect(branches(reply)).not.toContain(q1);
    expect(reply.text).not.toContain(q1);
    const other = await hit('foreign', 'GET', url);
    expect(other.status, other.text).toBe(200);
    expect(branches(other)).not.toContain(q1);
    expect(other.text).not.toContain(q1);
  });

  it('a revoked shift.manage answers 403 on the next call', async () => {
    const manager = await addRoleWithGrants(world.a, [
      { permission: 'shift.manage', scope: 'branch' },
    ]);
    const key = 'mgrQ1' as const;
    const saved = who[key];
    await holder(key, manager, 'q1', q1);
    try {
      const url = `/branches/${q1}/shifts/${who.techA.userId}`;
      const body = { version: 0, templateIds: [templates.q1] };
      expect((await hit(key, 'PUT', `${url}/${nextDay()}`, body)).status).toBe(200);
      await withTenant(world.a.tenantId, async (tx) => {
        await lockRbacRevision(tx);
        await tx.execute(sql`DELETE FROM role_permissions
          WHERE role_id = ${manager}::uuid AND permission_key = 'shift.manage'`);
      });
      await server.app.get(PermissionCache).invalidate(world.a.tenantId, [who[key].userId]);
      expect(codeOf(await hit(key, 'PUT', `${url}/${nextDay()}`, body))).toBe(forbidden403);
    } finally {
      who[key] = saved;
    }
  });
});
