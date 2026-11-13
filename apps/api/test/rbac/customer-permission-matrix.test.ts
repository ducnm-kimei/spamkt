// S3-20c (brief §14 gate for S3; permissions.md §2, §5, §7.1 item 2h, §8; US-CUS-02/04/07/09;
// erd.md decisions 29-30; CLAUDE.md invariants 1, 2, 7, 8): every customer READ route (a mounted
// route whose @RequirePermission is customer.* and whose verb is GET, plus the two POSTs that change
// no business data: the full phone reveal and the signed photo URL; discover() reads the metadata
// of the real app) x every actor of support/customer-world.ts x every fixed customer. The expected
// outcome comes from the INDEPENDENT model support/customer-access.ts (documents + fixture
// assignees, consent and merge state), never from production code:
//   403 PERMISSION_DENIED  the permission is not held at any scope (random id: the check precedes
//                          any lookup; skin/health also needs customer.view, §7.1 item 2h)
//   2xx                    held and the model reaches the customer
//   404 NOT_FOUND          held and not reached, merged, or a customer of tenant B (same body,
//                          requestId aside)
//   409 CONSENT_REQUIRED   skin/health in scope without an effective clinical_data consent (Q-28)
// Every successful skin/health read writes exactly one customer.clinical_viewed row on the
// customer, and a successful full phone reveal one customer.phone_viewed row; no row otherwise
// (invariants 7, 8). Error bodies never carry a skin/health marker nor a fixture phone. A mounted
// customer read route without an entry in CUSTOMER_READ_ROUTE_SPECS, or an entry without a route,
// turns the suite red. The customer WRITE routes are covered by S3-20d. Negative proof: a widened
// cell (technician, then Sale customer.view assigned -> all) written as the schema owner is
// reported for exactly the holders of that role, on exactly the cells the widened table reaches.
// Real server, Compose Postgres/Redis, no external service (the photo URL is signed locally).
// CUSTOMER_MATRIX_OUT=<file> writes the ledger (fixture keys and codes only, never ids nor text).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import type { DocMatrix, TenantKey } from '../support/chat-access.js';
import type { ChatActorRef } from '../support/chat-world.js';
import {
  clinicalAccess,
  consentReadable,
  CUSTOMER_COLUMNS,
  customerSeenBy,
  customerVisible,
  holdsCustomerPermission,
  phoneFullVisible,
} from '../support/customer-access.js';
import {
  CUSTOMER_PERMISSION_OF,
  CUSTOMER_READ_ROUTE_SPECS,
  type CustomerRouteSpec,
  isCustomerReadRoute,
  missingCustomerSpecs,
  staleCustomerSpecs,
} from '../support/customer-route-specs.js';
import {
  allMarkers,
  buildCustomerWorld,
  chatCustomerIds,
  type CustomerFixture,
  type CustomerWorld,
} from '../support/customer-world.js';
import { send } from '../support/http.js';
import {
  callRoute,
  discover,
  isTenantRow,
  type Out,
  type Row,
} from '../support/permission-driver.js';
import { parsePermissionsDoc, type TenantWorld } from '../support/permission-world.js';
import {
  bindHost,
  codeOf,
  json,
  openSession,
  type Server,
  startServer,
} from '../support/session-http.js';

const matrix = parsePermissionsDoc();

// One server for discovery and for the requests; closed in afterAll (the shared pool with it).
const server: Server = await startServer();
const rows = discover(server.app);
const tenantRows = rows.filter(isTenantRow);
const readRows = tenantRows.filter(
  (r) => isCustomerReadRoute(r) && r.route in CUSTOMER_READ_ROUTE_SPECS,
);
const rowOf = (route: string) => readRows.find((r) => r.route === route);
const specOf = (row: Row) => CUSTOMER_READ_ROUTE_SPECS[row.route]!;

let world: CustomerWorld;
/** The photo written for each consented fixture customer (customer id -> photo id). */
const photos = new Map<string, string>();
/** Fixture phones (E.164 and national forms), in memory only: never logged nor in the ledger. */
const phoneForms: string[] = [];
/** Tag and field definitions written per tenant (the definition lists). */
const defs = { a: [] as string[], b: [] as string[] };
const ledger: Record<string, unknown>[] = [];

interface Expected {
  readonly status: number;
  readonly code: string;
}
const DENIED: Expected = { status: 403, code: 'PERMISSION_DENIED' };
const NOT_FOUND: Expected = { status: 404, code: 'NOT_FOUND' };
const CONSENT: Expected = { status: 409, code: 'CONSENT_REQUIRED' };
const label = (o: Pick<Out, 'status' | 'code'>) =>
  `${o.status}${o.code === '' ? '' : ` ${o.code}`}`;
const okOf = (row: Row, spec: CustomerRouteSpec): Expected => ({
  status: spec.ok ?? row.httpCode,
  code: spec.okCode ?? '',
});
const isOk = (e: Expected) => e.status >= 200 && e.status < 300;

const tenantOf = (w: CustomerWorld, key: TenantKey): TenantWorld => (key === 'a' ? w.cw.a : w.cw.b);

const tokens = new Map<string, string>();
async function tokenOf(tenant: TenantWorld, userId: string): Promise<string> {
  let token = tokens.get(userId);
  if (token === undefined) {
    token = (await openSession(tenant.tenantId, userId)).token;
    tokens.set(userId, token);
  }
  return token;
}

/** `row` with `:photoId` filled (callRoute fills :id and :sessionId only). */
const withPhoto = (row: Row, photoId: string | undefined): Row =>
  photoId === undefined
    ? row
    : { ...row, r: { ...row.r, path: row.r.path.replace(':photoId', photoId) } };
const photoParamOf = (spec: CustomerRouteSpec, cust: CustomerFixture | undefined) =>
  spec.photoParam
    ? ((cust === undefined ? undefined : photos.get(cust.id)) ?? uuidv7())
    : undefined;

/** The functional permission is missing at every scope (§5 -> 403, before any lookup). Skin/health
 * needs customer.view too (§7.1 item 2h, clinicalAccess step 1); assumption: the full phone as
 * well (phoneFullVisible is within customer.view; no fixture actor holds one without the other). */
function deniedFor(m: DocMatrix, spec: CustomerRouteSpec, actor: ChatActorRef): boolean {
  const view = holdsCustomerPermission(m, actor, 'customer.view');
  if (spec.check === 'phone')
    return !view || !holdsCustomerPermission(m, actor, 'customer.phone.full');
  if (spec.check === 'clinicalView')
    return !view || !holdsCustomerPermission(m, actor, 'customer.clinical.view');
  return !view;
}

/** Expected outcome of `actor` on a customer route against `cust` (the model). */
function customerExpected(
  m: DocMatrix,
  w: CustomerWorld,
  row: Row,
  spec: CustomerRouteSpec,
  actor: ChatActorRef,
  cust: CustomerFixture,
): Expected {
  if (deniedFor(m, spec, actor)) return DENIED;
  const ok = okOf(row, spec);
  const seen = customerSeenBy(cust, actor.key);
  switch (spec.check) {
    case 'clinicalView': {
      const outcome = clinicalAccess(m, 'a', actor, seen, 'view');
      if (outcome === 'ok') return ok;
      if (outcome === 'consent_required') return CONSENT;
      return outcome === 'not_found' ? NOT_FOUND : DENIED;
    }
    case 'phone':
      return phoneFullVisible(m, 'a', actor, seen) ? ok : NOT_FOUND;
    case 'consentView':
      return consentReadable(m, 'a', actor, seen) ? ok : NOT_FOUND;
    default: {
      // US-CUS-02: a merged id opens the kept profile when the kept one is in scope, else 404.
      if (spec.followsMerge && cust.merged) {
        const kept = w.customers.find((c) => c.key === cust.mergedInto);
        if (kept === undefined) throw new Error('FIXTURE_MERGE_TARGET_MISSING');
        return customerVisible(m, 'a', actor, customerSeenBy(kept, actor.key)) ? ok : NOT_FOUND;
      }
      return customerVisible(m, 'a', actor, seen) ? ok : NOT_FOUND;
    }
  }
}

/** A 404 body without its per-request id (permissions.md §5: the same body for every 404). */
const bodyOf404 = (text: string) => {
  const rest = { ...json(text) };
  delete rest.requestId;
  return JSON.stringify(rest);
};
const baseline404 = new Map<string, string>();

/** The 404 body of a random id on `row` (owner of tenant A), the reference of "same body". */
async function ensureBaseline(row: Row, spec: CustomerRouteSpec, w: CustomerWorld): Promise<void> {
  if (baseline404.has(row.route)) return;
  const owner = w.cw.actors.find((x) => x.key === 'owner')!;
  const token = await tokenOf(w.cw.a, owner.userId);
  const filled = withPhoto(row, photoParamOf(spec, undefined));
  const out = await callRoute(server, filled, w.cw.a.host, token, { id: uuidv7() }, spec.body?.());
  if (out.status !== 404) throw new Error(`BASELINE_NOT_404 ${row.route} ${out.status}`);
  baseline404.set(row.route, bodyOf404(out.text));
}

interface Cell {
  readonly route: string;
  readonly who: string;
  readonly cust: string;
}

/** Records one cell (unless `record` is false); a deviation is appended to `bad`. */
function check(bad: string[], cell: Cell, expected: Expected, actual: Out, record: boolean): void {
  if (record) ledger.push({ ...cell, expected: label(expected), actual: label(actual) });
  const where = `${cell.route} ${cell.who} ${cell.cust}`;
  if (label(actual) !== label(expected)) {
    bad.push(`${where}: expected ${label(expected)}, got ${label(actual)}`);
    return;
  }
  if (actual.status === 404) {
    const base = baseline404.get(cell.route);
    if (base !== undefined && bodyOf404(actual.text) !== base) {
      bad.push(`${where}: 404 body differs from the 404 of a random id`);
    }
  }
}

/** Error bodies carry no skin/health marker and no fixture phone; a 200 outside the skin/health
 * and phone routes carries no marker either (US-CUS-09: not in the profile, timeline, lists). */
function leaks(bad: string[], cell: Cell, spec: CustomerRouteSpec, out: Out, w: CustomerWorld) {
  const where = `${cell.route} ${cell.who} ${cell.cust}`;
  const scanMarkers = out.status >= 400 || spec.check !== 'clinicalView';
  if (scanMarkers && allMarkers(w).some((m) => out.text.includes(m)))
    bad.push(`${where}: a skin/health marker in a ${out.status} body`);
  if (out.status >= 400 && phoneForms.some((p) => out.text.includes(p)))
    bad.push(`${where}: a fixture phone in a ${out.status} body`);
}

const countAudit = async (tenantId: string, action: string, objectId?: string) => {
  const { rows: found } = await withTenant(tenantId, (tx) =>
    tx.execute<{ n: number }>(
      objectId === undefined
        ? sql`SELECT count(*)::int AS n FROM audit_logs WHERE action = ${action}`
        : sql`SELECT count(*)::int AS n FROM audit_logs
            WHERE action = ${action} AND object_id = ${objectId}::uuid`,
    ),
  );
  return found[0]!.n;
};
/** [tenant A total, tenant B total, rows on the customer in its own tenant]. */
async function auditSnapshot(w: CustomerWorld, action: string, cust: CustomerFixture | undefined) {
  return [
    await countAudit(w.cw.a.tenantId, action),
    await countAudit(w.cw.b.tenantId, action),
    cust === undefined ? 0 : await countAudit(tenantOf(w, cust.tenant).tenantId, action, cust.id),
  ];
}

const caseOf = (want: Expected, cust: CustomerFixture) =>
  want.status === 403
    ? '403'
    : want.status === 404
      ? cust.tenant === 'b'
        ? '404 tenant'
        : cust.merged
          ? '404 merged'
          : '404 scope'
      : want.status === 409
        ? '409 consent'
        : 'ok';

/** Every actor x every fixed customer (tenant A and `c-b-q1`) on a customer route; returns the
 * deviations. A user without the permission is called once with a random id. On an audited route
 * the audit rows are counted around every call (+1 on the customer exactly when 2xx). */
async function customerCases(
  row: Row,
  spec: CustomerRouteSpec,
  w: CustomerWorld,
  m: DocMatrix = matrix,
  record = true,
): Promise<string[]> {
  const bad: string[] = [];
  await ensureBaseline(row, spec, w);
  const audited = spec.audit;
  for (const actor of w.cw.actors) {
    const token = await tokenOf(w.cw.a, actor.userId);
    if (deniedFor(m, spec, actor)) {
      const cell = { route: row.route, who: actor.key, cust: '-' };
      const before = audited === undefined ? undefined : await auditSnapshot(w, audited, undefined);
      const filled = withPhoto(row, photoParamOf(spec, undefined));
      const out = await callRoute(
        server,
        filled,
        w.cw.a.host,
        token,
        { id: uuidv7() },
        spec.body?.(),
      );
      check(bad, cell, DENIED, out, record);
      leaks(bad, cell, spec, out, w);
      if (audited !== undefined) {
        const after = await auditSnapshot(w, audited, undefined);
        if (after.join() !== before!.join())
          bad.push(`${row.route} ${actor.key} -: audit row on 403`);
      }
      continue;
    }
    for (const cust of w.customers) {
      const want = customerExpected(m, w, row, spec, actor, cust);
      const cell = { route: row.route, who: actor.key, cust: cust.key };
      const before = audited === undefined ? undefined : await auditSnapshot(w, audited, cust);
      const filled = withPhoto(row, photoParamOf(spec, cust));
      const out = await callRoute(
        server,
        filled,
        w.cw.a.host,
        token,
        { id: cust.id },
        spec.body?.(),
      );
      check(bad, { ...cell, case: caseOf(want, cust) } as Cell, want, out, record);
      leaks(bad, cell, spec, out, w);
      if (audited !== undefined) {
        const after = await auditSnapshot(w, audited, cust);
        // Invariants 7, 8: one row per successful read, none otherwise (whatever the model said).
        const delta = isOk(out) ? 1 : 0;
        const expected = [before![0]! + delta, before![1]!, before![2]! + delta];
        if (after.join() !== expected.join())
          bad.push(
            `${row.route} ${actor.key} ${cust.key}: ${audited} rows +${after.map((n, i) => n - before![i]!).join('/')} (A/B/customer), expected +${delta}/0/+${delta}`,
          );
      }
    }
  }
  return bad;
}

/** GET `path` with every page (cursor); the status of the first non-200 page stops it. */
async function pages(
  w: CustomerWorld,
  path: string,
  token: string,
): Promise<{ out: Out; items: Record<string, unknown>[] }> {
  const items: Record<string, unknown>[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page++) {
    const query = `limit=50${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`;
    const reply = await send(
      server.port,
      'GET',
      `${w.cw.a.host}:${server.port}`,
      `${path}?${query}`,
      {
        lines: [['authorization', `Bearer ${token}`]],
      },
    );
    const out = {
      status: reply.status,
      code: reply.status >= 400 ? codeOf(reply).slice(4) : '',
      text: reply.text,
    };
    if (reply.status !== 200) return { out, items };
    const body = json(reply.text) as {
      items: Record<string, unknown>[];
      nextCursor: string | null;
    };
    items.push(...body.items);
    cursor = body.nextCursor;
    if (cursor === null) return { out, items };
  }
  throw new Error(`${path}: more than 50 pages`);
}

/** One phone identity per non-merged fixture customer (both tenants), one tag and one field
 * definition per tenant, one before/after photo per consented customer (the 0051 trigger needs the
 * consent); explicit SQL as spa_app in withTenant (RLS applies). */
async function decorate(w: CustomerWorld): Promise<void> {
  const crypto = server.app.get(CryptoService);
  let next = 10_000_000 + Math.floor(Math.random() * 80_000_000);
  for (const key of ['a', 'b'] as const) {
    const t = tenantOf(w, key);
    const uploader = w.cw.senders[key];
    await withTenant(t.tenantId, async (tx) => {
      await crypto.initialize(tx, t.tenantId);
      const indexes: { id: string; bidx: Buffer }[] = [];
      for (const cust of w.customers.filter((c) => c.tenant === key && !c.merged)) {
        const value = `+849${String(next++)}`;
        phoneForms.push(value, `0${value.slice(3)}`);
        const index = await crypto.blindIndex(tx, t.tenantId, new Sensitive(value), 'phone');
        if (index === null) throw new Error('FIXTURE_NO_BLIND_INDEX');
        await tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind,
            value, value_bidx)
          VALUES (${uuidv7()}, ${t.tenantId}, ${cust.id}, 'phone', ${value},
            ${Buffer.from(index, 'hex')})`);
        indexes.push({ id: cust.id, bidx: Buffer.from(index, 'hex') });
      }
      // One duplicate pair per tenant (the first customer claims the second one's phone), so
      // GET /customers/duplicates lists something for whoever sees both sides.
      const [first, second] = indexes;
      if (first !== undefined && second !== undefined) {
        await tx.execute(sql`INSERT INTO customer_phone_claims (tenant_id, customer_id, value_bidx,
            created_by)
          VALUES (${t.tenantId}, ${first.id}, ${second.bidx}, ${uploader})`);
      }
      const [tag, field] = [uuidv7(), uuidv7()];
      await tx.execute(sql`INSERT INTO customer_tag_defs (id, tenant_id, name, color)
        VALUES (${tag}, ${t.tenantId}, 'Ma tran', 'rose')`);
      await tx.execute(sql`INSERT INTO customer_field_defs (id, tenant_id, key, label, type)
        VALUES (${field}, ${t.tenantId}, 'ma_tran', 'Ma tran', 'text')`);
      defs[key].push(tag, field);
      for (const cust of w.customers.filter((c) => c.tenant === key && c.consent)) {
        const photoId = uuidv7();
        await tx.execute(sql`INSERT INTO customer_clinical_photos (id, tenant_id, customer_id,
            kind, storage_key, mime_type, size_bytes, uploaded_by)
          VALUES (${photoId}, ${t.tenantId}, ${cust.id}, 'before',
            ${`tenants/${t.tenantId}/clinical/${cust.id}/${photoId}.jpg`}, 'image/jpeg', 2048,
            ${uploader})`);
        photos.set(cust.id, photoId);
      }
    });
  }
}

beforeAll(async () => {
  world = await buildCustomerWorld(bindHost, matrix);
  await decorate(world);
}, 180_000);
afterAll(async () => {
  const file = process.env.CUSTOMER_MATRIX_OUT;
  if (file) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(ledger, null, 1));
  }
  await server.app.close();
  await closeDatabase();
});

describe('customer read route coverage (the write routes: S3-20d)', () => {
  it('every mounted customer read route has an entry (a new read route turns this red)', () => {
    // 11 read routes when this was written (S3-20c).
    expect(tenantRows.filter(isCustomerReadRoute).length).toBeGreaterThanOrEqual(11);
    expect(missingCustomerSpecs(tenantRows, CUSTOMER_READ_ROUTE_SPECS)).toEqual([]);
  });

  it('no entry is stale: every entry names a mounted customer read route', () => {
    expect(staleCustomerSpecs(tenantRows, CUSTOMER_READ_ROUTE_SPECS)).toEqual([]);
  });

  it('each read route declares the permission the documents name for what it does', () => {
    const wrong = readRows
      .filter((r) => r.permission !== CUSTOMER_PERMISSION_OF[specOf(r).check])
      .map((r) => `${r.route}: ${r.permission}`);
    expect(wrong).toEqual([]);
    for (const r of readRows) expect(r.access).toBe('permission');
  });

  it('a mounted read route without an entry, or an entry without a route, is reported (negative proof)', () => {
    const fake = [
      { verb: 'GET', route: 'GET /customers/:id/export', permission: 'customer.export' },
      { verb: 'PATCH', route: 'PATCH /customers/:id', permission: 'customer.edit' },
      { verb: 'POST', route: 'POST /customers/:id/merge', permission: 'customer.edit' },
      { verb: 'GET', route: 'GET /conversations', permission: 'chat.view' },
    ];
    expect(missingCustomerSpecs(fake, CUSTOMER_READ_ROUTE_SPECS)).toEqual([
      'GET /customers/:id/export',
    ]);
    expect(staleCustomerSpecs(fake, { 'GET /customers/:id/export': {}, 'GET /gone': {} })).toEqual([
      'GET /gone',
    ]);
  });
});

describe('lists and definitions', () => {
  it('GET /customers (every page, default filters): ids ∩ fixtures = customerVisible', async () => {
    const row = rowOf('GET /customers');
    expect(row).toBeDefined();
    const spec = specOf(row!);
    const known = new Set([...world.customers.map((c) => c.id), ...chatCustomerIds(world)]);
    const foreign = new Set(world.customers.filter((c) => c.tenant === 'b').map((c) => c.id));
    const chatB = new Set(
      [...world.cw.convs, ...world.cw.copies]
        .filter((c) => c.tenant === 'b' && c.customerId !== null)
        .map((c) => c.customerId!),
    );
    const bad: string[] = [];
    for (const actor of world.cw.actors) {
      const token = await tokenOf(world.cw.a, actor.userId);
      const cell = { route: row!.route, who: actor.key, cust: '*' };
      if (deniedFor(matrix, spec, actor)) {
        const out = await callRoute(server, row!, world.cw.a.host, token, undefined, undefined);
        check(bad, cell, DENIED, out, true);
        continue;
      }
      const { out, items } = await pages(world, row!.r.path, token);
      if (out.status !== 200) {
        check(bad, cell, okOf(row!, spec), out, true);
        continue;
      }
      const ids = new Set(items.map((i) => String(i.id)));
      const expected = world.customers
        .filter((c) => customerVisible(matrix, 'a', actor, customerSeenBy(c, actor.key)))
        .map((c) => c.key)
        .sort();
      const actual = world.customers
        .filter((c) => ids.has(c.id))
        .map((c) => c.key)
        .sort();
      ledger.push({ ...cell, expected: expected.join(','), actual: actual.join(',') });
      if (actual.join(',') !== expected.join(','))
        bad.push(`${cell.route} ${actor.key}: expected [${expected}], got [${actual}]`);
      if ([...ids].some((id) => foreign.has(id) || chatB.has(id)))
        bad.push(`${cell.route} ${actor.key}: tenant B customer listed`);
      if ([...ids].some((id) => !known.has(id)))
        bad.push(`${cell.route} ${actor.key}: an id outside the fixture world listed`);
      if (allMarkers(world).some((m) => out.text.includes(m)))
        bad.push(`${cell.route} ${actor.key}: a skin/health marker listed`);
    }
    expect(bad).toEqual([]);
  }, 300_000);

  describe.each(['GET /customer-tags', 'GET /customer-fields', 'GET /customers/duplicates'])(
    '%s',
    (route) => {
      it('403 without customer.view, 200 with it; nothing of tenant B', async () => {
        const row = rowOf(route);
        expect(row).toBeDefined();
        const spec = specOf(row!);
        const bad: string[] = [];
        const foreign = [
          ...defs.b,
          ...world.customers.filter((c) => c.tenant === 'b').map((c) => c.id),
          world.cw.b.tenantId,
        ];
        for (const actor of world.cw.actors) {
          const token = await tokenOf(world.cw.a, actor.userId);
          const cell = { route, who: actor.key, cust: '-' };
          const want = deniedFor(matrix, spec, actor) ? DENIED : okOf(row!, spec);
          const out = await callRoute(server, row!, world.cw.a.host, token, undefined, undefined);
          check(bad, cell, want, out, true);
          leaks(bad, cell, spec, out, world);
          if (out.status !== 200) continue;
          if (foreign.some((id) => out.text.includes(id)))
            bad.push(`${route} ${actor.key}: a tenant B record listed`);
          if (spec.check === 'definitions' && !defs.a.some((id) => out.text.includes(id)))
            bad.push(`${route} ${actor.key}: the tenant A definition is missing`);
        }
        expect(bad).toEqual([]);
      }, 120_000);
    },
  );
});

describe.each(readRows.filter((r) => specOf(r).target === 'customer'))('$route', (row) => {
  const spec = specOf(row);
  it('403 / 2xx / 404 scope / 404 merged / 404 tenant / 409 for every user x customer (the model)', async () => {
    expect(await customerCases(row, spec, world)).toEqual([]);
  }, 300_000);
});

describe('skin/health and phone reads are audited on the whole matrix', () => {
  it('every audited route is in the matrix (clinical view, notes, photo URL, phone reveal)', () => {
    const audited = readRows
      .filter((r) => specOf(r).audit !== undefined)
      .map((r) => `${r.route} ${specOf(r).audit}`)
      .sort();
    expect(audited).toEqual(
      [
        'GET /customers/:id/clinical customer.clinical_viewed',
        'GET /customers/:id/clinical/notes customer.clinical_viewed',
        'POST /customers/:id/clinical/photos/:photoId/url customer.clinical_viewed',
        'POST /customers/:id/phone/reveal customer.phone_viewed',
      ].sort(),
    );
    // The photo URL reaches a real photo of every consented fixture customer (200 in scope).
    expect(world.customers.filter((c) => c.consent).every((c) => photos.has(c.id))).toBe(true);
  });
});

describe('negative proof: a widened scope cell is reported for exactly its role holders', () => {
  /** permissions.md §2 with one cell changed (what a careless seed or migration would write). */
  const widened = (
    permission: string,
    column: (typeof CUSTOMER_COLUMNS)[number],
    scope: 'branch' | 'all',
  ) => {
    const copy: DocMatrix = Object.fromEntries(Object.entries(matrix).map(([k, v]) => [k, [...v]]));
    copy[permission]![CUSTOMER_COLUMNS.indexOf(column)] = scope;
    return copy;
  };
  /** "who cust" of the cells where the widened table reaches and the document gives 404. */
  const newlyReached = (w: CustomerWorld, row: Row, spec: CustomerRouteSpec, wide: DocMatrix) =>
    w.cw.actors
      .flatMap((actor) =>
        w.customers
          .filter(
            (c) =>
              !deniedFor(matrix, spec, actor) &&
              isOk(customerExpected(wide, w, row, spec, actor, c)) &&
              label(customerExpected(matrix, w, row, spec, actor, c)) === label(NOT_FOUND),
          )
          .map((c) => `${actor.key} ${c.key}`),
      )
      .sort();
  const cellsOf = (bad: readonly string[]) =>
    bad.map((l) => l.split(' ').slice(2, 4).join(' ').replace(/:$/, '')).sort();
  const whoOf = (bad: readonly string[]) =>
    [...new Set(cellsOf(bad).map((c) => c.split(' ')[0]!))].sort();
  const holdersOf = (w: CustomerWorld, role: 'technician' | 'sale') =>
    w.cw.actors
      .filter((x) => x.assignments.some((a) => a.role === role))
      .map((x) => x.key)
      .sort();
  const setScope = (
    w: CustomerWorld,
    role: 'technician' | 'sale',
    permission: string,
    scope: string,
  ) =>
    asOwnerTenant(w.cw.a.tenantId, async (client) => {
      const res = await client.query(
        'UPDATE role_permissions SET scope = $1 WHERE tenant_id = $2 AND role_id = $3 AND permission_key = $4',
        [scope, w.cw.a.tenantId, w.cw.a.roleIds[role], permission],
      );
      if (res.rowCount !== 1) throw new Error(`FIXTURE_GRANT_MISSING ${role} ${permission}`);
    });

  it('technician customer.view -> all, then Sale customer.view -> all', async () => {
    const scratch = await buildCustomerWorld(bindHost, matrix);
    const row = rowOf('GET /customers/:id')!;
    expect(row).toBeDefined();
    const spec = specOf(row);
    // The world as built conforms to the documents...
    expect(await customerCases(row, spec, scratch, matrix, false)).toEqual([]);

    for (const role of ['technician', 'sale'] as const) {
      // ...until one cell is widened: <role> customer.view assigned -> all (not `branch`: permissions.md
      // §4.2 `branch` does not cover `assigned`, so assigned -> branch also narrows reach at other branches).
      await setScope(scratch, role, 'customer.view', 'all');
      const bad = await customerCases(row, spec, scratch, matrix, false);
      expect(bad.length).toBeGreaterThan(0);
      expect(bad.filter((l) => !l.endsWith('expected 404 NOT_FOUND, got 200'))).toEqual([]);
      expect(whoOf(bad)).toEqual(holdersOf(scratch, role));
      expect(cellsOf(bad)).toEqual(
        newlyReached(scratch, row, spec, widened('customer.view', role, 'all')),
      );
      // Back to the document: no deviation again.
      await setScope(scratch, role, 'customer.view', 'assigned');
      expect(await customerCases(row, spec, scratch, matrix, false)).toEqual([]);
    }
  }, 300_000);
});
