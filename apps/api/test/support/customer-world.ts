// S3-20b: the customer permission world. The chat world (S2-19a + S3-20a: two provisioned tenants,
// one user per system role, multi, the S1-22 custom user, saleQ1, saleNoQueue, viewOnly) plus fixed
// customers whose assignees, consent and merge state are known before any request (BuiltCustomer:
// the model in customer-access.ts never reads the database back). Each live customer has one 1-1
// conversation on its branch's account: its M6 branch membership (S15-06b).
//
// Customers, assignees, consents, skin/health rows and the merge are explicit SQL as spa_app in
// withTenant (RLS applies). spa_app holds INSERT on customer_assignees since migration 0042 and
// UPDATE (merged_into_id, merged_at, version) on customers since 0044, so nothing here needs the
// schema owner (CLAUDE.md invariant 1; chat-world.ts predates 0042). Skin/health text is sealed by
// the real CryptoService with the bindings of clinical-read-http.test.ts
// (`<table>.<column>:<row id>`), after a granted clinical_data consent (the 0051 trigger refuses
// otherwise). Every customer with a consent, and `c-q1-none` (data kept, consent then withdrawn: 409),
// gets one skin profile `LEAK-SKIN-<rand>` and one doctor note `LEAK-NOTE-<rand>`; the markers stay
// in memory for leak scans and are never logged nor written to a ledger.
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { readKeyVersion } from '../../src/platform/crypto/envelope.js';
import { ConfigKeyProvider } from '../../src/platform/crypto/key-provider.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { TenantKeyRepository } from '../../src/platform/crypto/tenant-key.repository.js';
import { type Tx, withTenant } from '../../src/platform/db/index.js';
import type { DocMatrix, TenantKey } from './chat-access.js';
import { buildChatWorld, type ChatActorRef, type ChatWorld } from './chat-world.js';
import type { BuiltCustomer, CustomerLoc } from './customer-access.js';
import { SYSTEM_COLUMNS, type TenantWorld } from './permission-world.js';
import { config } from './session-http.js';

const crypto = new CryptoService(new ConfigKeyProvider(config), new TenantKeyRepository());

type AssigneeKind = 'sale' | 'technician';

export interface CustomerFixture extends BuiltCustomer {
  readonly id: string;
  /** The primary branch id. */
  readonly branchId: string;
  /** Assignee rows as built (same order as `assignees`). */
  readonly assigneeRows: readonly { readonly userId: string; readonly kind: AssigneeKind }[];
  /** The skin/health markers written for this customer (null: no skin/health rows). In memory
   * only: never log them. */
  readonly markers: { readonly skin: string; readonly note: string } | null;
  /** The kept customer of a merged one (its fixture key), null otherwise. */
  readonly mergedInto: string | null;
}

export interface CustomerWorld {
  readonly cw: ChatWorld;
  /** Fixed customers (tenant A, then `c-b-q1`). Keys start with `c-` so they never collide with
   * the conversation keys of the chat world (whose customers are other rows: chatCustomerIds). */
  readonly customers: readonly CustomerFixture[];
  /** Copies made by freshCustomer (routes with side effects), in creation order. */
  readonly copies: CustomerFixture[];
}

interface Spec {
  readonly key: string;
  readonly tenant: TenantKey;
  readonly primary: CustomerLoc;
  readonly assignees: readonly {
    readonly label: string;
    readonly userId: string;
    readonly kind: AssigneeKind;
  }[];
  /** The latest clinical_data consent is granted. */
  readonly consent: boolean;
  /** Write skin/health rows (always with `consent`; without it the consent is then withdrawn). */
  readonly clinical: boolean;
  readonly mergedInto: { readonly key: string; readonly id: string } | null;
}

const tenantOf = (cw: ChatWorld, key: TenantKey): TenantWorld => (key === 'a' ? cw.a : cw.b);
const marker = (kind: 'SKIN' | 'NOTE') => `LEAK-${kind}-${randomBytes(6).toString('hex')}`;
const seal = (tx: Tx, tenantId: string, binding: string, text: string) =>
  crypto.encrypt(tx, tenantId, binding, new Sensitive(Buffer.from(text, 'utf8')));

/** Who records consents and writes skin/health rows: the doctor actor in tenant A, the owner of
 * tenant B (chat-world `senders.b`). */
function clinicalAuthor(cw: ChatWorld, tenant: TenantKey): string {
  if (tenant === 'b') return cw.senders.b;
  const doctor = cw.actors.find((x) => x.key === 'doctor');
  if (doctor === undefined) throw new Error('FIXTURE_ACTOR_MISSING doctor');
  return doctor.userId;
}

async function place(cw: ChatWorld, spec: Spec): Promise<CustomerFixture> {
  if (spec.tenant === 'b' && spec.primary !== 'q1') throw new Error('FIXTURE_NO_BRANCH');
  if (spec.consent && !spec.clinical) throw new Error('FIXTURE_CONSENT_WITHOUT_DATA');
  const t = tenantOf(cw, spec.tenant);
  const branchId = spec.primary === 'q1' ? t.q1 : t.q3;
  const accountId = spec.tenant === 'a' ? cw.accounts.a[spec.primary] : cw.accounts.b.q1;
  const recorder = cw.senders[spec.tenant];
  const author = clinicalAuthor(cw, spec.tenant);
  const id = uuidv7();
  const markers = spec.clinical ? { skin: marker('SKIN'), note: marker('NOTE') } : null;
  await withTenant(t.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source)
      VALUES (${id}, ${t.tenantId}, ${branchId}, 'manual')`);
    // S15-06b, ADR 0003 M6: branch membership. A live customer gets one 1-1 conversation (thread
    // id = customer id) on chat-world's account of its branch, listed only for that branch, so a
    // custom-role `branch` grant keeps reaching exactly the customers of its branch.
    if (spec.mergedInto === null) {
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at)
        VALUES (${uuidv7()}, ${t.tenantId}, ${branchId}, ${accountId}, ${id}, 'user', ${id}, 'new',
          now(), now())`);
    }
    for (const x of spec.assignees) {
      await tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
        VALUES (${t.tenantId}, ${id}, ${x.userId}, ${x.kind})`);
    }
    const consent = (status: 'granted' | 'withdrawn') =>
      tx.execute(sql`INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status,
          text_version, method, recorded_by)
        VALUES (${uuidv7()}, ${t.tenantId}, ${id}, ${branchId}, 'clinical_data', ${status}, 'v1',
          'staff_attested', ${recorder})`);
    if (markers !== null) {
      await consent('granted');
      const profileId = uuidv7();
      const skin = await seal(
        tx,
        t.tenantId,
        `customer_clinical_profiles.skin_condition_enc:${profileId}`,
        markers.skin,
      );
      await tx.execute(sql`INSERT INTO customer_clinical_profiles (id, tenant_id, customer_id,
          skin_condition_enc, key_version, updated_by)
        VALUES (${profileId}, ${t.tenantId}, ${id}, ${skin}, ${readKeyVersion(skin)}, ${author})`);
      const noteId = uuidv7();
      const body = await seal(
        tx,
        t.tenantId,
        `customer_clinical_notes.body_enc:${noteId}`,
        markers.note,
      );
      await tx.execute(sql`INSERT INTO customer_clinical_notes (id, tenant_id, customer_id,
          branch_id, kind, body_enc, key_version, author_user_id)
        VALUES (${noteId}, ${t.tenantId}, ${id}, ${branchId}, 'doctor_note', ${body},
          ${readKeyVersion(body)}, ${author})`);
      // erd.md decision 30: the latest record wins (created_at is clock_timestamp(), the id a
      // later UUID v7), so the data stays and the effective consent is gone.
      if (!spec.consent) await consent('withdrawn');
    }
    if (spec.mergedInto !== null) {
      // erd.md §9 "Gộp": merged_into_id + merged_at (+ version), checked by the merge_guard
      // trigger. The fixture merges a customer that has no identity, conversation, assignee or
      // tag, so the other steps of a real merge (moving rows, customer_merges, audit) have nothing
      // to move; this is the SQL of customer-profile-fixture.ts, not a call of the merge service.
      await tx.execute(sql`UPDATE customers SET merged_into_id = ${spec.mergedInto.id},
          merged_at = now(), version = version + 1
        WHERE id = ${id}`);
    }
  });
  return {
    key: spec.key,
    tenant: spec.tenant,
    primary: spec.primary,
    assignees: spec.assignees.map((x) => ({ label: x.label, kind: x.kind })),
    consent: spec.consent,
    merged: spec.mergedInto !== null,
    id,
    branchId,
    assigneeRows: spec.assignees.map((x) => ({ userId: x.userId, kind: x.kind })),
    markers,
    mergedInto: spec.mergedInto?.key ?? null,
  };
}

/** Actors holding `assigned` on some customer.* permission (permissions.md §2 / their custom
 * grants): each gets a Q.1 customer of its own (`c-q1-mine-<key>`), as a `technician` assignee when
 * it holds the technician role, else as the `sale` (the kinds that template gives `assigned`). */
function assignedCustomerHolders(matrix: DocMatrix, actors: readonly ChatActorRef[]) {
  const permissions = Object.keys(matrix).filter((p) => p.startsWith('customer.'));
  return actors.filter((x) =>
    x.assignments.some((a) => {
      const role = a.role;
      if (role === 'custom') {
        return Object.entries(x.customGrants ?? {}).some(
          ([p, s]) => p.startsWith('customer.') && s === 'assigned',
        );
      }
      return permissions.some((p) => matrix[p]?.[SYSTEM_COLUMNS.indexOf(role)] === 'assigned');
    }),
  );
}

export async function buildCustomerWorld(
  bindHost: (host: string, tenantId: string) => void,
  matrix: DocMatrix,
): Promise<CustomerWorld> {
  const cw = await buildChatWorld(bindHost, matrix);
  const ref = (key: string, kind: AssigneeKind) => {
    const found = cw.actors.find((x) => x.key === key);
    if (found === undefined) throw new Error(`FIXTURE_ACTOR_MISSING ${key}`);
    return { label: key, userId: found.userId, kind };
  };
  // The Sale of Q.1 who is not an actor: the `sale` assignee of chat-world's q1-other.
  const otherSaleId = cw.convs.find((c) => c.key === 'q1-other')?.assignees[0]?.userId;
  if (otherSaleId === undefined) throw new Error('FIXTURE_ACTOR_MISSING otherSale');
  const otherSale = { label: 'otherSale', userId: otherSaleId, kind: 'sale' as const };
  const plain = { consent: false, clinical: false, mergedInto: null };
  const specs: Spec[] = [
    ...assignedCustomerHolders(matrix, cw.actors).map((x): Spec => ({
      key: `c-q1-mine-${x.key}`,
      tenant: 'a',
      primary: 'q1',
      assignees: [
        ref(x.key, x.assignments.some((a) => a.role === 'technician') ? 'technician' : 'sale'),
      ],
      ...plain,
    })),
    { key: 'c-q1-other', tenant: 'a', primary: 'q1', assignees: [otherSale], ...plain },
    // Skin/health data kept, consent withdrawn: 409 CONSENT_REQUIRED in scope.
    {
      key: 'c-q1-none',
      tenant: 'a',
      primary: 'q1',
      assignees: [],
      consent: false,
      clinical: true,
      mergedInto: null,
    },
    { key: 'c-q3-none', tenant: 'a', primary: 'q3', assignees: [], ...plain },
    {
      key: 'c-q3-mine-sale',
      tenant: 'a',
      primary: 'q3',
      assignees: [ref('sale', 'sale')],
      ...plain,
    },
    {
      key: 'c-q1-consent',
      tenant: 'a',
      primary: 'q1',
      assignees: [],
      consent: true,
      clinical: true,
      mergedInto: null,
    },
    {
      key: 'c-q1-tech-consent',
      tenant: 'a',
      primary: 'q1',
      assignees: [ref('technician', 'technician')],
      consent: true,
      clinical: true,
      mergedInto: null,
    },
  ];
  const customers: CustomerFixture[] = [];
  for (const spec of specs) customers.push(await place(cw, spec));
  // Assumption (the documents name no target): merged into c-q1-other, a customer without
  // skin/health rows or consent, so no other fixture's clinical lineage changes.
  const kept = customers.find((c) => c.key === 'c-q1-other')!;
  customers.push(
    await place(cw, {
      key: 'c-merged',
      tenant: 'a',
      primary: 'q1',
      assignees: [],
      ...plain,
      mergedInto: { key: kept.key, id: kept.id },
    }),
  );
  // A consented customer of tenant B with skin/health data: only the tenant keeps it out of reach.
  customers.push(
    await place(cw, {
      key: 'c-b-q1',
      tenant: 'b',
      primary: 'q1',
      assignees: [],
      consent: true,
      clinical: true,
      mergedInto: null,
    }),
  );
  return { cw, customers, copies: [] };
}

/** A new customer with the same tenant, primary branch, assignees, consent state, skin/health
 * rows (fresh markers) and merge target as `cust`, for a route with side effects. */
export async function freshCustomer(
  world: CustomerWorld,
  cust: CustomerFixture,
): Promise<CustomerFixture> {
  if (cust.assigneeRows.length !== cust.assignees.length) {
    throw new Error('FIXTURE_ASSIGNEES_MISMATCH');
  }
  let mergedInto: Spec['mergedInto'] = null;
  if (cust.mergedInto !== null) {
    const kept = world.customers.find((c) => c.key === cust.mergedInto);
    if (kept === undefined) throw new Error('FIXTURE_MERGE_TARGET_MISSING');
    mergedInto = { key: kept.key, id: kept.id };
  }
  const copy = await place(world.cw, {
    key: cust.key,
    tenant: cust.tenant,
    primary: cust.primary,
    assignees: cust.assignees.map((x, i) => ({ ...x, userId: cust.assigneeRows[i]!.userId })),
    consent: cust.consent,
    clinical: cust.markers !== null,
    mergedInto,
  });
  world.copies.push(copy);
  return copy;
}

/**
 * Ids of the customers buildChatWorld created for its conversations (chat-world.ts `build`: one
 * per 1-1 thread, fixed ones and freshCopy copies), in both tenants. They are real rows of the same
 * tenants, unknown to the customer model (their keys belong to the chat world, not to
 * `customers`). S3-20c: a list matrix must not compare the whole list; it checks the expected
 * `customers` ids and drops these ids from the "unexpected" set (any other id is a leak).
 */
export const chatCustomerIds = (world: CustomerWorld): Set<string> =>
  new Set(
    [...world.cw.convs, ...world.cw.copies].flatMap((c) =>
      c.customerId === null ? [] : [c.customerId],
    ),
  );

/** Every skin/health marker written so far (fixed customers and copies), for leak scans. */
export const allMarkers = (world: CustomerWorld): string[] =>
  [...world.customers, ...world.copies].flatMap((c) =>
    c.markers === null ? [] : [c.markers.skin, c.markers.note],
  );
