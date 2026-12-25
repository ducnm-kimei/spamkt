// S3-20c (brief §14 gate for S3; permissions.md §2, §5, §7.1 item 2h, §8; US-CUS-02/04/07/09;
// erd.md decisions 29-30; CLAUDE.md invariants 1, 2, 7, 8): every customer READ route (a mounted
// route whose @RequirePermission is customer.* and whose verb is GET, plus the three POSTs that
// change no business data: the full phone reveal, the signed photo URL and the bulk lookup
// (S18-07a); discover() reads the metadata of the real app) x every actor of
// support/customer-world.ts x every fixed customer. The expected outcome comes from the INDEPENDENT
// model support/customer-access.ts (documents + fixture assignees, consent and merge state), never
// from production code:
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
// turns the suite red. S3-20d adds every customer WRITE route (profile, phones, tags, merge,
// creation with customer.edit; consents, skin/health profile, notes and photos with
// customer.clinical.note), each permitted call on a fresh copy of the fixture customer
// (freshCustomer) with real second parameters, a refused call leaving the copy unchanged; and the
// coverage becomes every customer route: a mounted customer.* or /customer* route without an entry
// (read or write), or an entry without a route, turns the suite red. Negative proof: a widened
// cell (technician, then Sale customer.view assigned -> all) written as the schema owner is
// reported for exactly the holders of that role, on exactly the cells the widened table reaches.
// Real server, Compose Postgres/Redis, no external service (the photo URL is signed locally).
// CUSTOMER_MATRIX_OUT=<file> writes the ledger (fixture keys and codes only, never ids nor text).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomInt } from 'node:crypto';
import { type SQL, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import type { DocMatrix, TenantKey } from '../support/chat-access.js';
import { holdsPermission } from '../support/chat-access.js';
import type { ChatActorRef } from '../support/chat-world.js';
import {
  clinicalAccess,
  clinicalRecordAccess,
  consentReadable,
  CUSTOMER_COLUMNS,
  type CustomerPermission,
  customerCreatable,
  customerEditable,
  customerReach,
  customerSeenBy,
  customerVisible,
  holdsCustomerPermission,
  mergeOutcome,
  phoneFullVisible,
} from '../support/customer-access.js';
import {
  CUSTOMER_APPOINTMENT_WRITE_ROUTES,
  CUSTOMER_PERMISSION_OF,
  CUSTOMER_IMPORT_ROUTES,
  CUSTOMER_OUTREACH_ROUTES,
  CUSTOMER_PORTAL_ROUTES,
  CUSTOMER_READ_ROUTE_SPECS,
  type CustomerRouteSpec,
  CUSTOMER_SETTINGS_ROUTES,
  isCustomerReadRoute,
  isCustomerRoute,
  missingCustomerRoutes,
  missingCustomerSpecs,
  staleCustomerRoutes,
  staleCustomerSpecs,
} from '../support/customer-route-specs.js';
import {
  allMarkers,
  buildCustomerWorld,
  chatCustomerIds,
  type CustomerFixture,
  type CustomerWorld,
  freshCustomer,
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
  config,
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
/** One package per fixture customer (customer id -> package id; merged keys follow the kept one). */
const packages = new Map<string, string>();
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
const MERGED: Expected = { status: 409, code: 'CUSTOMER_MERGED' };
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

/** `row` with `:photoId` and `:pid` filled (callRoute fills :id and :sessionId only). */
const withReadParams = (
  row: Row,
  photoId: string | undefined,
  packageId: string | undefined,
): Row => {
  let path = row.r.path;
  if (photoId !== undefined) path = path.replace(':photoId', photoId);
  if (packageId !== undefined) path = path.replace(':pid', packageId);
  return path === row.r.path ? row : { ...row, r: { ...row.r, path } };
};
const photoParamOf = (spec: CustomerRouteSpec, cust: CustomerFixture | undefined) =>
  spec.photoParam
    ? ((cust === undefined ? undefined : photos.get(cust.id)) ?? uuidv7())
    : undefined;
const packageParamOf = (spec: CustomerRouteSpec, cust: CustomerFixture | undefined) =>
  spec.packageParam
    ? ((cust === undefined ? undefined : packages.get(cust.id)) ?? uuidv7())
    : undefined;

/** The functional permission is missing at every scope (§5 -> 403, before any lookup). Skin/health
 * needs customer.view too (§7.1 item 2h, clinicalAccess step 1); assumption: the full phone as
 * well (phoneFullVisible is within customer.view; no fixture actor holds one without the other). */
function deniedFor(m: DocMatrix, spec: CustomerRouteSpec, actor: ChatActorRef): boolean {
  if (spec.requiresAppointmentView && !holdsPermission(m, actor, 'appointment.view')) return true;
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
  const filled = withReadParams(
    row,
    photoParamOf(spec, undefined),
    packageParamOf(spec, undefined),
  );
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
      : want.code === 'CUSTOMER_MERGED'
        ? '409 merged'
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
      const filled = withReadParams(
        row,
        photoParamOf(spec, undefined),
        packageParamOf(spec, undefined),
      );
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
      const filled = withReadParams(row, photoParamOf(spec, cust), packageParamOf(spec, cust));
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
    for (const cust of w.customers.filter((c) => c.tenant === key && !c.merged)) {
      packages.set(cust.id, await addPackage(w, cust));
    }
    for (const cust of w.customers.filter((c) => c.tenant === key && c.merged)) {
      const kept = w.customers.find((c) => c.key === cust.mergedInto);
      const keptPackage = kept === undefined ? undefined : packages.get(kept.id);
      if (keptPackage !== undefined) packages.set(cust.id, keptPackage);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// S3-20d: the customer and skin/health WRITE routes. Every permitted call works on a fresh copy of
// the fixture customer (freshCustomer: same tenant, primary branch, assignees, consent, skin/health
// rows and merge target), and the second path parameter is a real record of that copy (its phone,
// a tag of its tenant, its photo). A call answering anything but 2xx leaves the copy unchanged
// (the customer row, its identities, tags, consents, skin/health rows, merges, phone claims and
// audit rows; invariants 1, 2, 3, 7, 8).

type WriteCheck =
  | 'create'
  | 'edit'
  | 'optOut'
  | 'merge'
  | 'clinicalWrite'
  | 'clinicalNote'
  | 'consentRecord'
  | 'order'
  | 'package'
  | 'payment'
  | 'refund';

/** The permission the documents name for each write (permissions.md §2, §7.1 item 2h, §7.14;
 * US-CUS-03, 05, 06, 08, 10; S19-03b): profile, phones, tags, merge and creation with customer.edit;
 * skin/health writes and consent records with customer.clinical.note; orders with customer.order;
 * packages with customer.package (S13-01b); payments with customer.payment (S19-04b); order returns
 * and balance adjustments with customer.refund (S33-03c, S33-04a). */
const WRITE_PERMISSION_OF: Record<WriteCheck, CustomerPermission> = {
  create: 'customer.edit',
  edit: 'customer.edit',
  optOut: 'customer.edit',
  merge: 'customer.edit',
  clinicalWrite: 'customer.clinical.note',
  clinicalNote: 'customer.clinical.note',
  consentRecord: 'customer.clinical.note',
  order: 'customer.order',
  package: 'customer.package',
  payment: 'customer.payment',
  refund: 'customer.refund',
};

/** What one call needs, built for the copy right before it. */
interface Prepared {
  readonly body?: unknown;
  /** The second path parameter (`param` of the spec). */
  readonly param?: string;
  /** Other customers the call touches (merge: the second side), checked unchanged on a refusal. */
  readonly also?: readonly CustomerFixture[];
}

interface CustomerWriteSpec {
  readonly check: WriteCheck;
  /** The second path parameter the matrix fills. */
  readonly param?:
    ':identityId' | ':tagId' | ':photoId' | ':oid' | ':pid' | ':gid' | ':appointmentId';
  readonly prepare?: (w: CustomerWorld, target: CustomerFixture) => Promise<Prepared>;
  /** Status of the permitted call when it is not the handler's success status (with `note`). */
  readonly ok?: number;
  readonly okCode?: string;
  readonly note?: string;
}

const tenantIdOf = (w: CustomerWorld, c: Pick<CustomerFixture, 'tenant'>) =>
  tenantOf(w, c.tenant).tenantId;
const inTenantOf = async <T extends Record<string, unknown>>(tenantId: string, query: SQL) =>
  (await withTenant(tenantId, (tx) => tx.execute<T>(query))).rows;
const versionOf = async (w: CustomerWorld, c: CustomerFixture) =>
  (
    await inTenantOf<{ v: number }>(
      tenantIdOf(w, c),
      sql`SELECT version AS v FROM customers WHERE id = ${c.id}`,
    )
  )[0]!.v;

/** A national phone the fixture has never used (both forms kept for the leak scan). */
function newPhone(): { national: string; e164: string } {
  const national = `091${String(randomInt(1_000_000, 10_000_000))}`;
  const e164 = `+84${national.slice(1)}`;
  phoneForms.push(national, e164);
  return { national, e164 };
}

/** One phone identity on `c` (explicit SQL as spa_app in withTenant, as decorate). */
async function addPhone(
  w: CustomerWorld,
  c: CustomerFixture,
): Promise<{ id: string; bidx: Buffer }> {
  const crypto = server.app.get(CryptoService);
  const tenantId = tenantIdOf(w, c);
  const { e164 } = newPhone();
  const id = uuidv7();
  let bidx: Buffer | undefined;
  await withTenant(tenantId, async (tx) => {
    await crypto.initialize(tx, tenantId);
    const index = await crypto.blindIndex(tx, tenantId, new Sensitive(e164), 'phone');
    if (index === null) throw new Error('FIXTURE_NO_BLIND_INDEX');
    bidx = Buffer.from(index, 'hex');
    await tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value,
        value_bidx)
      VALUES (${id}, ${tenantId}, ${c.id}, 'phone', ${e164}, ${bidx})`);
  });
  return { id, bidx: bidx! };
}

/** A before/after photo row of `c` (only with a consent: the 0051 trigger refuses otherwise). */
async function addPhoto(w: CustomerWorld, c: CustomerFixture): Promise<string> {
  const tenantId = tenantIdOf(w, c);
  const id = uuidv7();
  await inTenantOf(
    tenantId,
    sql`INSERT INTO customer_clinical_photos (id, tenant_id, customer_id, kind, storage_key,
        mime_type, size_bytes, uploaded_by)
      VALUES (${id}, ${tenantId}, ${c.id}, 'before',
        ${`tenants/${tenantId}/clinical/${c.id}/${id}.jpg`}, 'image/jpeg', 2048,
        ${w.cw.senders[c.tenant]})`,
  );
  return id;
}

let sessionDay = 0;
/** S13-03b: a completed appointment of `c` (unmerged) at its branch, performed by the tenant owner (SQL as spa_app).
 * The FK appointments_performer_fk needs the branch_performers row; each call takes its own day slot. */
async function addSession(w: CustomerWorld, c: CustomerFixture): Promise<string> {
  const tenantId = tenantIdOf(w, c);
  const owner = w.cw.senders[c.tenant];
  const serviceId = await addService(w, c);
  const id = uuidv7();
  const day = `${(sessionDay += 1)} days`;
  await inTenantOf(
    tenantId,
    sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${tenantId}, ${c.branchId}, ${serviceId})`,
  );
  await inTenantOf(
    tenantId,
    sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${tenantId}, ${c.branchId}, ${owner}) ON CONFLICT DO NOTHING`,
  );
  await inTenantOf(
    tenantId,
    sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
        performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
      VALUES (${id}, ${tenantId}, ${c.id}, ${c.branchId}, ${serviceId}, ${owner},
        now() + ${day}::interval, now() + ${day}::interval + interval '30 minutes',
        now() + ${day}::interval + interval '30 minutes', 'completed', 'staff', ${owner})`,
  );
  return id;
}

/** The tag definition decorate wrote for the tenant of `c`. */
const tagOf = (c: CustomerFixture) => defs[c.tenant][0]!;

/** S19-03b: an active service of the tenant of `c` for an order line (SQL as spa_app, RLS). */
async function addService(w: CustomerWorld, c: CustomerFixture): Promise<string> {
  const tenantId = tenantIdOf(w, c);
  const id = uuidv7();
  await inTenantOf(
    tenantId,
    sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${id}, ${tenantId}, ${`Order ${id}`}, 30, 0)`,
  );
  return id;
}

/** S19-03b: the order's branch is `c`'s own, or the kept fixture's when `c` is merged. */
function orderBranchOf(w: CustomerWorld, c: CustomerFixture): string {
  if (!c.merged) return c.branchId;
  const kept = w.customers.find((x) => x.key === c.mergedInto);
  if (kept === undefined) throw new Error('FIXTURE_MERGE_TARGET_MISSING');
  return kept.branchId;
}

/** S19-03b: one active order with a single service line on `c` (SQL as spa_app). */
async function addOrder(w: CustomerWorld, c: CustomerFixture): Promise<string> {
  const tenantId = tenantIdOf(w, c);
  const orderId = uuidv7();
  const serviceId = await addService(w, c);
  await inTenantOf(
    tenantId,
    sql`INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by)
      VALUES (${orderId}, ${tenantId}, ${c.id}, ${orderBranchOf(w, c)},
        ${w.cw.senders[c.tenant]})`,
  );
  await inTenantOf(
    tenantId,
    sql`INSERT INTO customer_order_items
        (id, tenant_id, order_id, kind, service_id, unit_price_vnd)
      VALUES (${uuidv7()}, ${tenantId}, ${orderId}, 'service', ${serviceId}, 100000)`,
  );
  return orderId;
}

/** S13-01b: one active package with a single service line on `c` (SQL as spa_app). */
async function addPackage(w: CustomerWorld, c: CustomerFixture): Promise<string> {
  const tenantId = tenantIdOf(w, c);
  const packageId = uuidv7();
  const serviceId = await addService(w, c);
  await inTenantOf(
    tenantId,
    sql`INSERT INTO customer_packages (id, tenant_id, customer_id, title, branch_id, created_by)
      VALUES (${packageId}, ${tenantId}, ${c.id}, 'Ma tran', ${orderBranchOf(w, c)},
        ${w.cw.senders[c.tenant]})`,
  );
  await inTenantOf(
    tenantId,
    sql`INSERT INTO customer_package_items
        (id, tenant_id, package_id, service_id, sessions_included)
      VALUES (${uuidv7()}, ${tenantId}, ${packageId}, ${serviceId}, 5)`,
  );
  return packageId;
}

/** S19-04b: one payment on `c` (SQL as spa_app). */
async function addPayment(w: CustomerWorld, c: CustomerFixture): Promise<string> {
  const tenantId = tenantIdOf(w, c);
  const paymentId = uuidv7();
  await inTenantOf(
    tenantId,
    sql`INSERT INTO customer_payments
        (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind, actor_user_id)
      VALUES (${paymentId}, ${tenantId}, ${c.id}, ${orderBranchOf(w, c)}, 1000, 'cash',
        'payment', ${w.cw.senders[c.tenant]})`,
  );
  return paymentId;
}

/** S33-04a: one unspent adjustment grant on `c` (SQL as spa_app). */
async function addAdjustment(w: CustomerWorld, c: CustomerFixture): Promise<string> {
  const tenantId = tenantIdOf(w, c);
  const grantId = uuidv7();
  await inTenantOf(
    tenantId,
    sql`INSERT INTO customer_payments
        (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind, grant_source, reason,
          actor_user_id)
      VALUES (${grantId}, ${tenantId}, ${c.id}, ${orderBranchOf(w, c)}, 1000, 'grant', 'grant',
        'adjustment', 'Ma tran', ${w.cw.senders[c.tenant]})`,
  );
  return grantId;
}

/** A JPEG in the Compose MinIO (bucket spamkt-test) through the real slot route, as the owner of
 * the copy's tenant (a slot is the customer's, not the user's); the confirm under test then reads
 * it. Only for a consented copy: without one the slot route answers 409. */
async function uploadedSlot(w: CustomerWorld, c: CustomerFixture): Promise<string> {
  const store = config.storage;
  if (store === undefined || store.bucket !== 'spamkt-test')
    throw new Error('the photo confirm cells need the tools storage bucket spamkt-test');
  const t = tenantOf(w, c.tenant);
  const token = await tokenOf(t, w.cw.senders[c.tenant]);
  const reply = await send(
    server.port,
    'POST',
    `${t.host}:${server.port}`,
    `/customers/${c.id}/clinical/photos/uploads`,
    {
      body: JSON.stringify({ contentType: 'image/jpeg' }),
      lines: [['authorization', `Bearer ${token}`]],
    },
  );
  if (reply.status !== 201) throw new Error(`FIXTURE_SLOT ${reply.status}`);
  const slot = json(reply.text) as { uploadId: string; fields: Record<string, string> };
  const bytes = await sharp({
    create: { width: 16, height: 16, channels: 3, background: 'green' },
  })
    .jpeg()
    .toBuffer();
  const form = new FormData();
  for (const [n, v] of Object.entries(slot.fields)) form.append(n, v);
  form.append('file', new Blob([new Uint8Array(bytes)]), 'photo.jpg');
  const target = `${store.endpoint.replace(/\/$/, '')}/${store.bucket}`;
  const put = await fetch(target, { method: 'POST', body: form });
  if (put.status !== 204) throw new Error(`FIXTURE_UPLOAD ${put.status}`);
  return slot.uploadId;
}

const CUSTOMER_WRITE_ROUTE_SPECS: Record<string, CustomerWriteSpec> = {
  // US-CUS-03: the body names the primary branch; the cells are per branch (createCases).
  'POST /customers': { check: 'create' },
  'PATCH /customers/:id': {
    check: 'edit',
    prepare: async (w, c) => ({ body: { version: await versionOf(w, c), tier: 'vip' } }),
  },
  // US-CUS-06: the second side is another copy of the same fixture (same primary branch and
  // assignees, no conversation), with a recorded phone duplicate: the copy claims its phone.
  'POST /customers/:id/merge': {
    check: 'merge',
    prepare: async (w, c) => {
      const second = await freshCustomer(w, c);
      const phone = await addPhone(w, second);
      await inTenantOf(
        tenantIdOf(w, c),
        sql`INSERT INTO customer_phone_claims (tenant_id, customer_id, value_bidx, created_by)
          VALUES (${tenantIdOf(w, c)}, ${c.id}, ${phone.bidx}, ${w.cw.senders[c.tenant]})`,
      );
      return {
        body: {
          mergedCustomerId: second.id,
          keptVersion: await versionOf(w, c),
          mergedVersion: await versionOf(w, second),
        },
        also: [second],
      };
    },
  },
  // S6-06c: staff opt-out / opt-in (customer.edit within customer.view, unmerged profile).
  'POST /customers/:id/opt-out': {
    check: 'optOut',
    prepare: async () => ({ body: { reasonCode: 'customer_request' } }),
  },
  'POST /customers/:id/opt-in': {
    check: 'optOut',
    prepare: async () => ({ body: { reasonCode: 'entered_by_mistake' } }),
  },
  // S19-03b: customer.order within customer.view (permissions.md §7.14); a merged copy follows
  // merged_into_id one hop and uses the kept fixture's branch.
  'POST /customers/:id/orders': {
    check: 'order',
    prepare: async (w, c) => ({
      body: {
        branchId: orderBranchOf(w, c),
        items: [{ kind: 'service', serviceId: await addService(w, c), unitPriceVnd: 100000 }],
      },
    }),
  },
  'POST /customers/:id/orders/:oid/cancel': {
    check: 'order',
    param: ':oid',
    prepare: async (w, c) => ({ param: await addOrder(w, c), body: { reason: 'Ma tran' } }),
  },
  // S33-03c: customer.refund within customer.view (permissions.md §7.14). The service line keeps the
  // inventory permissions out of the matrix; the driver sends the Idempotency-Key (ROUTE_SPECS).
  'POST /customers/:id/orders/:oid/returns': {
    check: 'refund',
    param: ':oid',
    prepare: async (w, c) => {
      const orderId = await addOrder(w, c);
      const [item] = await inTenantOf<{ id: string }>(
        tenantIdOf(w, c),
        sql`SELECT id::text AS id FROM customer_order_items WHERE order_id = ${orderId}::uuid`,
      );
      return {
        param: orderId,
        body: {
          reason: 'Ma tran',
          lines: [{ orderItemId: item!.id, quantity: 1, valueVnd: 1_000 }],
        },
      };
    },
    ok: 409,
    okCode: 'ORDER_RETURN_UNPAID',
    note: 'the order of the copy is unpaid (409 after the permission and scope gates); the 201s: test/customer/customer-order-returns-http.test.ts',
  },
  // S13-01b: customer.package within customer.view (permissions.md §7.12); a merged copy follows
  // merged_into_id one hop and uses the kept fixture's branch.
  'POST /customers/:id/packages': {
    check: 'package',
    prepare: async (w, c) => ({
      body: {
        title: 'Ma tran',
        branchId: orderBranchOf(w, c),
        items: [{ serviceId: await addService(w, c), sessionsIncluded: 3 }],
      },
    }),
  },
  'POST /customers/:id/package-sales': {
    check: 'package',
    prepare: async (w, c) => {
      const branchId = orderBranchOf(w, c);
      return {
        body: {
          package: {
            title: 'Ma tran',
            branchId,
            items: [{ serviceId: await addService(w, c), sessionsIncluded: 3, priceVnd: 1 }],
          },
          sale: { branchId, discountVnd: 0 },
        },
      };
    },
  },
  'PATCH /customers/:id/packages/:pid': {
    check: 'package',
    param: ':pid',
    prepare: async (w, c) => ({
      param: await addPackage(w, c),
      body: { version: 1, title: 'Ma tran moi' },
    }),
  },
  'POST /customers/:id/packages/:pid/cancel': {
    check: 'package',
    param: ':pid',
    prepare: async (w, c) => ({
      param: await addPackage(w, c),
      body: { version: 1, reason: 'Ma tran' },
    }),
  },
  // S13-01c: manual use takes a session of the package's line; reversal's :uid stays literal (no
  // usage, 404 after the gates), so only the gates and the unchanged-on-refusal rule are checked.
  'POST /customers/:id/packages/:pid/usages': {
    check: 'package',
    param: ':pid',
    prepare: async (w, c) => {
      const packageId = await addPackage(w, c);
      const [item] = await inTenantOf<{ id: string }>(
        tenantIdOf(w, c),
        sql`SELECT id FROM customer_package_items WHERE package_id = ${packageId}`,
      );
      return { param: packageId, body: { itemId: item!.id, reason: 'Ma tran' } };
    },
  },
  'POST /customers/:id/packages/:pid/usages/:uid/reverse': {
    check: 'package',
    param: ':pid',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :uid is no usage (404 after the permission and scope gates). Cases: test/customer/customer-packages-http.test.ts.',
    prepare: async (w, c) => ({ param: await addPackage(w, c), body: { reason: 'Ma tran' } }),
  },
  // S33-01b: customer.refund within customer.view (permissions.md §7.14); the package of the copy
  // is on no order, so nobody has paid for it.
  'POST /customers/:id/packages/:pid/convert': {
    check: 'refund',
    param: ':pid',
    ok: 409,
    okCode: 'PACKAGE_ORDER_UNPAID',
    note: 'the package of the copy is on no order (409 after the permission and scope gates); the 201s: test/customer/customer-package-conversion-http.test.ts',
    prepare: async (w, c) => {
      const packageId = await addPackage(w, c);
      const [item] = await inTenantOf<{ id: string }>(
        tenantIdOf(w, c),
        sql`SELECT id FROM customer_package_items WHERE package_id = ${packageId}`,
      );
      return {
        param: packageId,
        body: {
          branchId: orderBranchOf(w, c),
          itemId: item!.id,
          sessions: 1,
          valuePerSessionVnd: 1_000,
          reason: 'Ma tran',
          version: 1,
        },
      };
    },
  },
  'POST /customers/:id/packages/:pid/conversions/:uid/reverse': {
    check: 'refund',
    param: ':pid',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :uid is no usage (404 after the permission and scope gates). Cases: test/customer/customer-package-conversion-http.test.ts.',
    prepare: async (w, c) => ({ param: await addPackage(w, c), body: { reason: 'Ma tran' } }),
  },
  // S19-04b: customer.payment within customer.view (permissions.md §7.14); a merged copy follows
  // merged_into_id one hop and uses the kept fixture's branch.
  'POST /customers/:id/payments': {
    check: 'payment',
    prepare: async (w, c) => ({
      body: { branchId: orderBranchOf(w, c), amountVnd: 1000, method: 'cash' },
    }),
  },
  'POST /customers/:id/payments/:pid/reverse': {
    check: 'payment',
    param: ':pid',
    prepare: async (w, c) => ({ param: await addPayment(w, c), body: { reason: 'Ma tran' } }),
  },
  // S33-04a: customer.refund within customer.view (permissions.md §7.14); a merged copy follows
  // merged_into_id one hop and uses the kept fixture's branch.
  'POST /customers/:id/balance-adjustments': {
    check: 'refund',
    prepare: async (w, c) => ({
      body: { branchId: orderBranchOf(w, c), amountVnd: 1000, reason: 'Ma tran' },
    }),
  },
  'POST /customers/:id/balance-adjustments/:gid/void': {
    check: 'refund',
    param: ':gid',
    prepare: async (w, c) => ({
      param: await addAdjustment(w, c),
      body: { reason: 'Ma tran' },
    }),
  },
  'POST /customers/:id/phones': {
    check: 'edit',
    prepare: async () => ({ body: { phone: newPhone().national } }),
  },
  'PUT /customers/:id/phones/:identityId': {
    check: 'edit',
    param: ':identityId',
    prepare: async (w, c) => ({
      param: (await addPhone(w, c)).id,
      body: { phone: newPhone().national },
    }),
  },
  'DELETE /customers/:id/phones/:identityId': {
    check: 'edit',
    param: ':identityId',
    prepare: async (w, c) => ({ param: (await addPhone(w, c)).id }),
  },
  'PUT /customers/:id/tags/:tagId': {
    check: 'edit',
    param: ':tagId',
    prepare: async (_w, c) => ({ param: tagOf(c) }),
  },
  // The tag is attached first, so the call really detaches it.
  'DELETE /customers/:id/tags/:tagId': {
    check: 'edit',
    param: ':tagId',
    prepare: async (w, c) => {
      await inTenantOf(
        tenantIdOf(w, c),
        sql`INSERT INTO customer_tags (tenant_id, customer_id, tag_id, created_by)
          VALUES (${tenantIdOf(w, c)}, ${c.id}, ${tagOf(c)}, ${w.cw.senders[c.tenant]})`,
      );
      return { param: tagOf(c) };
    },
  },
  // US-CUS-08: recording needs no prior consent; a consented copy withdraws, any other grants (the
  // text version v1 of the fixture records is set on tenant A first), at its primary branch.
  'POST /customers/:id/consents': {
    check: 'consentRecord',
    prepare: async (_w, c) => ({
      body: { status: c.consent ? 'withdrawn' : 'granted', branchId: c.branchId },
    }),
  },
  'PATCH /customers/:id/clinical/profile': {
    check: 'clinicalWrite',
    prepare: async (w, c) => {
      const found = await inTenantOf<{ v: number }>(
        tenantIdOf(w, c),
        sql`SELECT version AS v FROM customer_clinical_profiles WHERE customer_id = ${c.id}`,
      );
      return { body: { version: found[0]?.v ?? 0, allergies: 'Ma tran' } };
    },
  },
  'POST /customers/:id/clinical/notes': {
    check: 'clinicalNote',
    prepare: async (_w, c) => ({
      body: { kind: 'session_note', body: 'Ma tran', branchId: c.branchId },
    }),
  },
  'POST /customers/:id/clinical/photos/uploads': {
    check: 'clinicalWrite',
    prepare: async () => ({ body: { contentType: 'image/jpeg' } }),
  },
  // A real uploaded slot for a consented copy that is not merged; any other copy gets a random
  // upload id: the consent (409) and the scope (404) are checked before the upload is read.
  'POST /customers/:id/clinical/photos': {
    check: 'clinicalWrite',
    prepare: async (w, c) => ({
      body: {
        uploadId: c.consent && !c.merged ? await uploadedSlot(w, c) : uuidv7(),
        kind: 'before',
      },
    }),
  },
  // A real photo for a consented copy; any other copy has none (the 0051 trigger), a random id:
  // the consent (409) and the scope (404) are checked before the photo.
  'DELETE /customers/:id/clinical/photos/:photoId': {
    check: 'clinicalWrite',
    param: ':photoId',
    prepare: async (w, c) => ({ param: c.consent ? await addPhoto(w, c) : uuidv7() }),
  },
  // S13-03b: same gate as PATCH clinical/profile (writable + consent). A consented, unmerged copy gets a real
  // completed appointment (200); any other copy a random id: the 404 (merged/scope) and the 409 CONSENT_REQUIRED come first.
  'PUT /customers/:id/clinical/sessions/:appointmentId/metrics': {
    check: 'clinicalWrite',
    param: ':appointmentId',
    prepare: async (w, c) => ({
      param: c.consent && !c.merged ? await addSession(w, c) : uuidv7(),
      body: { version: 0, skinScore: 80, pigmentLevel: 'low' },
    }),
  },
  // A real photo of a consented, unmerged copy (the 0051 trigger refuses a photo otherwise); others a random id.
  'PUT /customers/:id/clinical/visibility': {
    check: 'clinicalWrite',
    prepare: async (w, c) => ({
      body: {
        itemKind: 'photo',
        itemId: c.consent && !c.merged ? await addPhoto(w, c) : uuidv7(),
        visibility: 'customer',
      },
    }),
  },
};

const writeRows = tenantRows.filter((r) => r.route in CUSTOMER_WRITE_ROUTE_SPECS);
const writeSpecOf = (row: Row) => CUSTOMER_WRITE_ROUTE_SPECS[row.route]!;
const withParam = (row: Row, spec: CustomerWriteSpec, value: string | undefined): Row =>
  spec.param === undefined
    ? row
    : { ...row, r: { ...row.r, path: row.r.path.replace(spec.param, value ?? uuidv7()) } };
const writeOk = (row: Row, spec: CustomerWriteSpec): Expected => ({
  status: spec.ok ?? row.httpCode,
  code: spec.okCode ?? '',
});

const fromClinical = (o: ReturnType<typeof clinicalAccess>, ok: Expected): Expected =>
  o === 'ok' ? ok : o === 'consent_required' ? CONSENT : o === 'not_found' ? NOT_FOUND : DENIED;

/** The write is refused at the permission gate (§5 -> 403, before any lookup). Skin/health,
 * orders, packages and payments also need customer.view (§7.1 item 2h, clinicalAccess step 1; §7.14). */
function writeDenied(m: DocMatrix, spec: CustomerWriteSpec, actor: ChatActorRef): boolean {
  const permission = WRITE_PERMISSION_OF[spec.check];
  if (
    permission === 'customer.clinical.note' ||
    permission === 'customer.order' ||
    permission === 'customer.package' ||
    permission === 'customer.payment' ||
    permission === 'customer.refund'
  )
    return (
      !holdsCustomerPermission(m, actor, 'customer.view') ||
      !holdsCustomerPermission(m, actor, permission)
    );
  return !holdsCustomerPermission(m, actor, permission);
}

/** Expected outcome of `actor` writing on `cust` (the model). */
function writeExpected(
  m: DocMatrix,
  row: Row,
  spec: CustomerWriteSpec,
  actor: ChatActorRef,
  cust: CustomerFixture,
): Expected {
  if (writeDenied(m, spec, actor)) return DENIED;
  const ok = writeOk(row, spec);
  const seen = customerSeenBy(cust, actor.key);
  switch (spec.check) {
    case 'edit':
      return customerEditable(m, 'a', actor, seen) ? ok : NOT_FOUND;
    case 'optOut':
      // S6-06c: a merged profile answers the same 404 as one out of scope (opt-out.service.ts).
      return !cust.merged && customerEditable(m, 'a', actor, seen) ? ok : NOT_FOUND;
    case 'merge': {
      // Both sides are copies of `cust`: the same reach (customer-access.test.ts). A merged copy
      // follows merged_into_id to the kept fixture (mergeOutcome: 409 CUSTOMER_MERGED for whoever
      // edits it, erd.md §9 "Gộp").
      let keptProfile;
      if (cust.merged) {
        const k = world.customers.find((c) => c.key === cust.mergedInto);
        if (k === undefined) throw new Error('FIXTURE_MERGE_TARGET_MISSING');
        keptProfile = customerSeenBy(k, actor.key);
      }
      const side = { seen, keptProfile };
      const outcome = mergeOutcome(m, 'a', actor, side, side);
      return outcome === 'ok' ? ok : outcome === 'already_merged' ? MERGED : NOT_FOUND;
    }
    case 'clinicalWrite':
      return fromClinical(clinicalAccess(m, 'a', actor, seen, 'note'), ok);
    case 'clinicalNote':
      return fromClinical(clinicalRecordAccess(m, 'a', actor, seen, cust.primary, true), ok);
    case 'consentRecord':
      return fromClinical(clinicalRecordAccess(m, 'a', actor, seen, cust.primary, false), ok);
    case 'order':
    case 'package':
    case 'payment':
    case 'refund': {
      // S19-03b/S13-01b/S19-04b: a merged id follows merged_into_id one hop to the kept profile
      // (§7.14, service).
      let profile = seen;
      if (cust.merged) {
        const kept = world.customers.find((c) => c.key === cust.mergedInto);
        if (kept === undefined) throw new Error('FIXTURE_MERGE_TARGET_MISSING');
        profile = customerSeenBy(kept, actor.key);
      }
      return customerVisible(m, 'a', actor, profile) &&
        customerReach(m, 'a', actor, profile, WRITE_PERMISSION_OF[spec.check])
        ? ok
        : NOT_FOUND;
    }
    case 'create':
      throw new Error('POST /customers has no target customer (createCases)');
  }
}

/** The customers' rows and everything a customer write touches, per tenant (spa_app, RLS). */
async function stateOf(w: CustomerWorld, custs: readonly CustomerFixture[]): Promise<string> {
  const out: string[] = [];
  for (const key of ['a', 'b'] as const) {
    const ids = custs.filter((c) => c.tenant === key).map((c) => c.id);
    if (ids.length === 0) continue;
    const list = sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    const rowsFound = await inTenantOf<{ s: string }>(
      tenantOf(w, key).tenantId,
      sql`SELECT json_build_object(
        'customers', (SELECT json_agg(json_build_object('id', id, 'v', version,
          'm', merged_into_id, 't', tier) ORDER BY id) FROM customers WHERE id IN (${list})),
        'audit', (SELECT count(*) FROM audit_logs WHERE object_id IN (${list})),
        'identities', (SELECT json_agg(json_build_object('id', id, 'b', encode(value_bidx, 'hex'))
          ORDER BY id) FROM customer_identities WHERE customer_id IN (${list})),
        'tags', (SELECT count(*) FROM customer_tags WHERE customer_id IN (${list})),
        'consents', (SELECT count(*) FROM consents WHERE customer_id IN (${list})),
        'profiles', (SELECT json_agg(version ORDER BY id) FROM customer_clinical_profiles
          WHERE customer_id IN (${list})),
        'notes', (SELECT count(*) FROM customer_clinical_notes WHERE customer_id IN (${list})),
        'photos', (SELECT count(*) FROM customer_clinical_photos WHERE customer_id IN (${list})),
        'metrics', (SELECT count(*) FROM customer_clinical_session_metrics WHERE customer_id IN (${list})),
        'visibility', (SELECT count(*) FROM customer_clinical_visibility WHERE customer_id IN (${list})),
        'merges', (SELECT count(*) FROM customer_merges
          WHERE kept_customer_id IN (${list}) OR merged_customer_id IN (${list})),
        'claims', (SELECT count(*) FROM customer_phone_claims WHERE customer_id IN (${list})),
        'optOuts', (SELECT count(*) FROM opt_out_events WHERE customer_id IN (${list})),
        'orders', (SELECT json_agg(json_build_object('id', id, 's', status, 'v', version)
          ORDER BY id) FROM customer_orders WHERE customer_id IN (${list})),
        'packages', (SELECT json_agg(json_build_object('id', id, 's', status, 'v', version,
          't', title, 'n', (SELECT count(*) FROM customer_package_items WHERE package_id = p.id))
          ORDER BY id) FROM customer_packages p WHERE customer_id IN (${list})),
        'payments', (SELECT count(*) FROM customer_payments WHERE customer_id IN (${list}))
      )::text AS s`,
    );
    out.push(`${key}:${rowsFound[0]!.s}`);
  }
  return out.join(' ');
}

/** The 404 body of a random id on `row` (owner of tenant A, a valid body built for a fixed
 * customer), the reference of "same body". */
async function writeBaseline(row: Row, spec: CustomerWriteSpec, w: CustomerWorld): Promise<void> {
  if (baseline404.has(row.route)) return;
  const owner = w.cw.actors.find((x) => x.key === 'owner')!;
  const token = await tokenOf(w.cw.a, owner.userId);
  const sample = await freshCustomer(
    w,
    w.customers.find((c) => c.key === 'c-q1-consent')!,
  );
  const prepared = (await spec.prepare?.(w, sample)) ?? {};
  const filled = withParam(row, spec, spec.param === undefined ? undefined : uuidv7());
  const out = await callRoute(server, filled, w.cw.a.host, token, { id: uuidv7() }, prepared.body);
  if (out.status !== 404) throw new Error(`BASELINE_NOT_404 ${row.route} ${out.status}`);
  baseline404.set(row.route, bodyOf404(out.text));
}

/** Markers in any write answer (writes never echo skin/health text), fixture phones in an error. */
function writeLeaks(bad: string[], where: string, out: Out, w: CustomerWorld): void {
  if (allMarkers(w).some((m) => out.text.includes(m)))
    bad.push(`${where}: a skin/health marker in a ${out.status} body`);
  if (out.status >= 400 && phoneForms.some((p) => out.text.includes(p)))
    bad.push(`${where}: a fixture phone in a ${out.status} body`);
}

/** Refusals per write group, for the "a refused call leaves nothing" summary. */
const refusedChecked = new Map<string, number>();
const groupOf = (route: string) =>
  route.includes('/clinical') || route.includes('/consents')
    ? 'clinical'
    : route.includes('/merge')
      ? 'merge'
      : route.includes('/phones')
        ? 'phone'
        : route.includes('/tags')
          ? 'tag'
          : route.includes('/balance-adjustments')
            ? 'adjustment'
            : route.includes('/payments')
              ? 'payment'
              : route.includes('/packages')
                ? 'package'
                : route.includes('/orders')
                  ? 'order'
                  : 'profile';

/** Every actor x every fixed customer on a write route, each call on a fresh copy; a refused call
 * (any non-2xx: 403, 404, 409) leaves the copy (and the merge's second side) unchanged. A user
 * without the permission is called once, on a copy of c-q1-consent. */
async function writeCases(
  row: Row,
  spec: CustomerWriteSpec,
  w: CustomerWorld,
  m: DocMatrix = matrix,
): Promise<string[]> {
  const bad: string[] = [];
  await writeBaseline(row, spec, w);
  const sample = w.customers.find((c) => c.key === 'c-q1-consent')!;
  for (const actor of w.cw.actors) {
    const token = await tokenOf(w.cw.a, actor.userId);
    const denied = writeDenied(m, spec, actor);
    for (const cust of denied ? [sample] : w.customers) {
      const want = denied ? DENIED : writeExpected(m, row, spec, actor, cust);
      const target = await freshCustomer(w, cust);
      const prepared = (await spec.prepare?.(w, target)) ?? {};
      const touched = [target, ...(prepared.also ?? [])];
      const before = await stateOf(w, touched);
      const filled = withParam(row, spec, prepared.param);
      const out = await callRoute(
        server,
        filled,
        w.cw.a.host,
        token,
        { id: target.id },
        prepared.body,
      );
      const cell = { route: row.route, who: actor.key, cust: denied ? '-' : cust.key };
      check(bad, { ...cell, case: caseOf(want, cust) } as Cell, want, out, true);
      const where = `${cell.route} ${cell.who} ${cell.cust}`;
      writeLeaks(bad, where, out, w);
      if (!isOk(out)) {
        if ((await stateOf(w, touched)) !== before)
          bad.push(`${where}: a refused call (${label(out)}) changed the customer`);
        const group = groupOf(row.route);
        refusedChecked.set(group, (refusedChecked.get(group) ?? 0) + 1);
      }
    }
  }
  return bad;
}

const customerCount = async (w: CustomerWorld) =>
  [
    await inTenantOf<{ n: number }>(w.cw.a.tenantId, sql`SELECT count(*)::int AS n FROM customers`),
    await inTenantOf<{ n: number }>(w.cw.b.tenantId, sql`SELECT count(*)::int AS n FROM customers`),
  ]
    .map((r) => r[0]!.n)
    .join('/');

/** POST /customers (S15-07, ADR 0003 M6/M19): every actor creates `{ fullName }`. 403 without
 * customer.edit, 403 with edit but a `branch`-only (or `own`) view, 201 with view `all` or
 * `assigned`. A create in tenant A leaves tenant B's customer count unchanged.
 * A refusal creates no customer in either tenant. */
async function createCases(row: Row, spec: CustomerWriteSpec, w: CustomerWorld): Promise<string[]> {
  const bad: string[] = [];
  for (const actor of w.cw.actors) {
    const token = await tokenOf(w.cw.a, actor.userId);
    const creatable = customerCreatable(matrix, 'a', actor);
    const want = creatable ? writeOk(row, spec) : DENIED;
    const before = await customerCount(w);
    const out = await callRoute(server, row, w.cw.a.host, token, undefined, {
      fullName: 'Khach Thu',
    });
    const kind = writeDenied(matrix, spec, actor)
      ? '403 no edit'
      : creatable
        ? 'ok'
        : '403 view scope';
    check(
      bad,
      { route: row.route, who: actor.key, cust: '-', case: kind } as Cell,
      want,
      out,
      true,
    );
    writeLeaks(bad, `${row.route} ${actor.key}`, out, w);
    if (!isOk(out)) {
      if ((await customerCount(w)) !== before)
        bad.push(`${row.route} ${actor.key}: a refused call created a customer`);
      refusedChecked.set('create', (refusedChecked.get('create') ?? 0) + 1);
    }
  }
  // Tenant isolation: creating a customer in tenant A never writes to tenant B.
  const owner = w.cw.actors.find((x) => x.key === 'owner')!;
  const beforeB = await inTenantOf<{ n: number }>(
    w.cw.b.tenantId,
    sql`SELECT count(*)::int AS n FROM customers`,
  );
  const foreign = await callRoute(
    server,
    row,
    w.cw.a.host,
    await tokenOf(w.cw.a, owner.userId),
    undefined,
    { fullName: 'Khach Thu' },
  );
  check(
    bad,
    { route: row.route, who: 'owner', cust: 'tenant B unchanged', case: 'ok' } as Cell,
    writeOk(row, spec),
    foreign,
    true,
  );
  const afterB = await inTenantOf<{ n: number }>(
    w.cw.b.tenantId,
    sql`SELECT count(*)::int AS n FROM customers`,
  );
  if (afterB[0]!.n !== beforeB[0]!.n) bad.push(`${row.route}: a customer was created in tenant B`);
  return bad;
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

describe('customer route coverage: every customer route, reads and writes (S3-20d)', () => {
  const all = { ...CUSTOMER_READ_ROUTE_SPECS, ...CUSTOMER_WRITE_ROUTE_SPECS };
  it('every mounted customer route has an entry (a new customer route turns this red)', () => {
    expect(missingCustomerRoutes(tenantRows, all)).toEqual([]);
  });

  it('no entry is stale, and no route has both a read and a write entry', () => {
    expect(staleCustomerRoutes(tenantRows, all)).toEqual([]);
    expect(
      Object.keys(CUSTOMER_WRITE_ROUTE_SPECS).filter((k) => k in CUSTOMER_READ_ROUTE_SPECS),
    ).toEqual([]);
  });

  it('the entries are exactly the customer.* routes discover() finds, import and export routes aside (28 when this was written)', () => {
    const declared = tenantRows.filter(
      (r) => r.permission?.startsWith('customer.') === true && isCustomerRoute(r),
    );
    expect(declared.length).toBeGreaterThanOrEqual(28);
    expect(Object.keys(all).length).toBe(declared.length);
    expect(declared.map((r) => r.route).sort()).toEqual(Object.keys(all).sort());
    expect(tenantRows.filter(isCustomerRoute).length).toBe(declared.length);
  });

  it('each write route declares the permission the documents name for what it does', () => {
    const wrong = writeRows
      .filter((r) => r.permission !== WRITE_PERMISSION_OF[writeSpecOf(r).check])
      .map((r) => `${r.route}: ${r.permission}`);
    expect(wrong).toEqual([]);
    for (const r of writeRows) expect(r.access).toBe('permission');
  });

  it('the /customer* routes outside the matrix are the definition writes, with tenant.settings', () => {
    const settings = tenantRows.filter((r) => CUSTOMER_SETTINGS_ROUTES.has(r.route));
    expect(settings.map((r) => r.route).sort()).toEqual([...CUSTOMER_SETTINGS_ROUTES].sort());
    for (const r of settings) expect(r.permission).toBe('tenant.settings');
  });

  it('the import routes outside the matrix are mounted and declare customer.import (S7-14c)', () => {
    const imports = tenantRows.filter((r) => CUSTOMER_IMPORT_ROUTES.has(r.route));
    expect(imports.map((r) => r.route).sort()).toEqual([...CUSTOMER_IMPORT_ROUTES].sort());
    for (const r of imports) {
      expect(r.permission).toBe('customer.import');
      expect(r.access).toBe('permission');
    }
    expect(
      isCustomerRoute({ route: 'POST /customers/imports', permission: 'customer.import' }),
    ).toBe(false);
    expect(
      isCustomerRoute({
        route: 'POST /customers/imports/:id/confirm',
        permission: 'customer.import',
      }),
    ).toBe(false);
  });

  it('the portal staff routes outside the matrix are mounted and declare their permissions (S11-06a)', () => {
    const portal = tenantRows.filter((r) => CUSTOMER_PORTAL_ROUTES.has(r.route));
    expect(portal.map((r) => r.route).sort()).toEqual([...CUSTOMER_PORTAL_ROUTES].sort());
    const permissionOf: Record<string, string> = {
      'GET /customers/:id/portal': 'customer.view',
      'POST /customers/:id/portal/code': 'customer.portal_invite',
      'POST /customers/:id/portal/code/:codeId/reveal': 'customer.portal_code_view',
      'POST /customers/:id/portal/revoke': 'customer.portal_invite',
      'POST /conversations/:id/portal-code': 'customer.portal_invite',
    };
    for (const r of portal) {
      expect(r.permission).toBe(permissionOf[r.route]);
      expect(r.access).toBe('permission');
    }
    expect(
      isCustomerRoute({ route: 'GET /customers/:id/portal', permission: 'customer.view' }),
    ).toBe(false);
  });

  it('the appointment write outside the matrix is mounted and declares appointment.create (S30-02a)', () => {
    const writes = tenantRows.filter((r) => CUSTOMER_APPOINTMENT_WRITE_ROUTES.has(r.route));
    expect(writes.map((r) => r.route).sort()).toEqual(
      [...CUSTOMER_APPOINTMENT_WRITE_ROUTES].sort(),
    );
    for (const r of writes) {
      expect(r.permission).toBe('appointment.create');
      expect(r.access).toBe('permission');
      expect(isCustomerRoute(r)).toBe(false);
    }
  });

  it('the outreach routes outside the matrix are mounted and declare customer.view (S34-01b)', () => {
    const outreach = tenantRows.filter((r) => CUSTOMER_OUTREACH_ROUTES.has(r.route));
    expect(outreach.map((r) => r.route).sort()).toEqual([...CUSTOMER_OUTREACH_ROUTES].sort());
    for (const r of outreach) {
      expect(r.permission).toBe('customer.view');
      expect(r.access).toBe('permission');
      expect(isCustomerRoute(r)).toBe(false);
    }
  });

  it('a mounted customer route without an entry, or an entry without a route, is reported (negative proof)', () => {
    const fake = [
      { verb: 'POST', route: 'POST /customers/:id/archive', permission: 'customer.edit' },
      { verb: 'PATCH', route: 'PATCH /customers/:id', permission: 'customer.edit' },
      { verb: 'POST', route: 'POST /customers/:id/notes', permission: 'chat.send' },
      { verb: 'POST', route: 'POST /customer-tags', permission: 'tenant.settings' },
      { verb: 'GET', route: 'GET /conversations', permission: 'chat.view' },
    ];
    expect(missingCustomerRoutes(fake, { 'PATCH /customers/:id': {} })).toEqual([
      'POST /customers/:id/archive',
      'POST /customers/:id/notes',
    ]);
    expect(staleCustomerRoutes(fake, { 'PATCH /customers/:id': {}, 'DELETE /gone': {} })).toEqual([
      'DELETE /gone',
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

  it('POST /customers/lookup (every fixed id): 403 without customer.view, else exactly the visible ones, masked', async () => {
    const row = rowOf('POST /customers/lookup');
    expect(row).toBeDefined();
    const spec = specOf(row!);
    const ids = world.customers.map((c) => c.id);
    // The request must hold the boundary rows: another tenant's and a merged customer.
    expect(world.customers.some((c) => c.tenant === 'b')).toBe(true);
    expect(world.customers.some((c) => c.merged)).toBe(true);
    expect(ids.length).toBeLessThanOrEqual(200);
    const keyOf = new Map(world.customers.map((c) => [c.id, c.key]));
    const hidden = new Set(
      world.customers.filter((c) => c.tenant === 'b' || c.merged).map((c) => c.id),
    );
    const bad: string[] = [];
    for (const actor of world.cw.actors) {
      const token = await tokenOf(world.cw.a, actor.userId);
      const cell = { route: row!.route, who: actor.key, cust: '*' };
      const want = deniedFor(matrix, spec, actor) ? DENIED : okOf(row!, spec);
      const out = await callRoute(server, row!, world.cw.a.host, token, undefined, { ids });
      check(bad, cell, want, out, true);
      leaks(bad, cell, spec, out, world);
      if (out.status !== 200) continue;
      const { items } = json(out.text) as { items: { id: string; phone: string | null }[] };
      // Request order; an omitted or extra id changes the list.
      const expected = world.customers
        .filter((c) => customerVisible(matrix, 'a', actor, customerSeenBy(c, actor.key)))
        .map((c) => c.key)
        .join(',');
      const actual = items.map((i) => keyOf.get(i.id) ?? 'unknown').join(',');
      if (actual !== expected)
        bad.push(`${cell.route} ${actor.key}: expected [${expected}], got [${actual}]`);
      if (items.some((i) => hidden.has(i.id)))
        bad.push(`${cell.route} ${actor.key}: a tenant B or merged customer returned`);
      // decorate() gives every unmerged fixture customer a phone: present, never in full.
      if (items.some((i) => i.phone === null))
        bad.push(`${cell.route} ${actor.key}: a phone is missing`);
      if (phoneForms.some((p) => out.text.includes(p)))
        bad.push(`${cell.route} ${actor.key}: a full fixture phone returned`);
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

describe('customer and skin/health writes (S3-20d)', () => {
  beforeAll(async () => {
    // US-CUS-08: recording a consent needs the tenant's consent text version; v1 is the version of
    // every fixture record (customer-world.ts), so the effective consents do not change.
    const owner = world.cw.actors.find((x) => x.key === 'owner')!;
    const reply = await send(server.port, 'PATCH', `${world.cw.a.host}:${server.port}`, '/tenant', {
      body: JSON.stringify({ consentTextVersion: 'v1' }),
      lines: [['authorization', `Bearer ${await tokenOf(world.cw.a, owner.userId)}`]],
    });
    if (reply.status !== 200) throw new Error(`FIXTURE_CONSENT_VERSION ${reply.status}`);
  }, 60_000);

  it('POST /customers: 403 without customer.edit or without an all/assigned view, 201 otherwise, the branch id is ignored', async () => {
    const row = writeRows.find((r) => r.route === 'POST /customers');
    expect(row).toBeDefined();
    expect(await createCases(row!, writeSpecOf(row!), world)).toEqual([]);
  }, 300_000);

  describe.each(writeRows.filter((r) => writeSpecOf(r).check !== 'create'))('$route', (row) => {
    const spec = writeSpecOf(row);
    it('403 / 2xx / 404 scope / 404 merged / 404 tenant / 409 for every user x customer, a refusal changes nothing', async () => {
      expect(await writeCases(row, spec, world)).toEqual([]);
    }, 600_000);
  });

  it('a refused call was checked unchanged in every write group (profile, phone, tag, merge, skin/health, create)', () => {
    for (const group of [
      'profile',
      'phone',
      'tag',
      'merge',
      'clinical',
      'create',
      'order',
      'package',
      'payment',
      'adjustment',
    ])
      expect(refusedChecked.get(group) ?? 0, group).toBeGreaterThan(0);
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
      // S15-06a: a manager already reaches every customer at `all`, so widening another role adds nothing for it.
      .filter((x) => x.assignments.some((a) => a.role === role))
      .filter((x) => !x.assignments.some((a) => a.role === 'manager'))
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
