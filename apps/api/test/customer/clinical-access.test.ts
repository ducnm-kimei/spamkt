// S3-12c (brainstorm §3.1-3.4; permissions.md §2, §5, §8; CLAUDE.md invariants 1, 2, 7): the sole
// access check of every clinical route, on real Postgres (spa_app, RLS) with the profile world.
// 403 without customer.view or the clinical permission; one 404 for a malformed id, another
// tenant's, merged or out of the intersection customer.view ∩ clinical scope; the row lock; the
// effective consent over the merge lineage; requireConsent's 409; the branch a writer records at.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ClinicalNeed,
  clinicalBranchCovered,
  clinicalCustomer,
  effectiveConsent,
  requireConsent,
} from '../../src/modules/customer/clinical/clinical-access.js';
import { permissionsOf } from '../../src/modules/customer/customer.service.js';
import { closeDatabase, sqlStateOf, type Tx, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { buildProfileWorld, type Key, type ProfileWorld } from './customer-profile-fixture.js';

let w: ProfileWorld;
let archived: string;
const uid = (key: Key) => w.actors[key].userId;
const access = (key: Key, id: string, need: ClinicalNeed, lock?: 'share' | 'update') =>
  withTenant(key === 'ownerT2' ? w.tb : w.ta, async (tx) =>
    clinicalCustomer(tx, await permissionsOf(tx, uid(key)), uid(key), id, need, lock),
  );
/** The rejection of `run` as "status code" (an AppException) or the raw error. */
async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error instanceof AppException
      ? { status: error.getStatus(), body: error.getResponse() }
      : error;
  }
  throw new Error('EXPECTED_A_FAILURE');
}
const denied = { status: 403, body: { code: 'PERMISSION_DENIED' } };
const notFound = { status: 404, body: { code: 'NOT_FOUND' } };
const consentRequired = { status: 409, body: { code: 'CONSENT_REQUIRED' } };
const record = (customerId: string, status: 'granted' | 'withdrawn', by: Key = 'owner') =>
  withTenant(w.ta, async (tx) => {
    const id = uuidv7();
    await tx.execute(sql`INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status,
        text_version, method, recorded_by)
      VALUES (${id}::uuid, ${w.ta}::uuid, ${customerId}::uuid, ${w.B}::uuid, 'clinical_data',
        ${status}, 'v1', 'staff_attested', ${uid(by)}::uuid)`);
    return id;
  });
const effective = (keptId: string) => withTenant(w.ta, (tx) => effectiveConsent(tx, keptId));
const required = (keptId: string) => withTenant(w.ta, (tx) => requireConsent(tx, keptId));

beforeAll(async () => {
  w = await buildProfileWorld('clinical-access');
  archived = uuidv7();
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO branches (id, tenant_id, name, status, archived_at)
      VALUES (${archived}, ${w.ta}, ${`Archived ${archived}`}, 'archived', now())`),
  );
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('clinicalCustomer', () => {
  it('clinical.view: owner, doctor, mgrB and ktvB (assigned) reach kB', async () => {
    for (const key of ['owner', 'doctor', 'mgrB', 'ktvB'] as const)
      expect(await access(key, w.k.kB, 'clinical.view')).toBe(w.k.kB);
    expect(await access('owner', w.k.kB.toUpperCase(), 'clinical.note')).toBe(w.k.kB);
  });

  it('S15-06a: mgrB (Quản lý, customer.* at all) reaches customers of branch C', async () => {
    expect(await access('mgrB', w.k.kC, 'clinical.view')).toBe(w.k.kC);
    expect(await access('mgrB', w.k.kSale, 'clinical.note')).toBe(w.k.kSale);
  });

  it('403 without customer.view or the clinical permission, before any lookup', async () => {
    for (const [key, need] of [
      ['saleB', 'clinical.view'],
      ['saleB', 'clinical.note'],
      ['viewAll', 'clinical.view'],
      ['chatOnly', 'consent.view'],
      ['phoneOnly', 'clinical.view'],
    ] as const)
      expect(await failureOf(() => access(key, w.k.kSale, need))).toEqual(denied);
    expect(await failureOf(() => access('saleB', 'x', 'clinical.view'))).toEqual(denied);
  });

  it('one 404 body for out of scope, another tenant, malformed and merged ids', async () => {
    const misses: [Key, string, ClinicalNeed][] = [
      ['ktvB', w.k.kC, 'clinical.view'],
      ['ktvB', w.k.kC, 'clinical.note'],
      ['owner', w.k.kForeign, 'clinical.view'],
      ['ownerT2', w.k.kB, 'clinical.view'],
      ['owner', 'x', 'clinical.view'],
      ['owner', 'x', 'consent.view'],
      ['owner', w.k.kMerged, 'clinical.view'],
      ['owner', w.k.kMerged, 'consent.view'],
      ['saleB', w.k.kB, 'consent.view'],
    ];
    for (const [key, id, need] of misses)
      expect(await failureOf(() => access(key, id, need)), `${key} ${need}`).toEqual(notFound);
  });

  it('consent.view needs customer.view only: saleB reaches its assigned customer', async () => {
    expect(await access('saleB', w.k.kSale, 'consent.view')).toBe(w.k.kSale);
    expect(await access('viewAll', w.k.kC, 'consent.view')).toBe(w.k.kC);
  });

  it.each(['update', 'share'] as const)(
    'lock %s holds the customer row until the transaction ends',
    async (lock) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      const owner = uid('owner');
      const first = withTenant(w.ta, async (tx) => {
        const perms = await permissionsOf(tx, owner);
        await clinicalCustomer(tx, perms, owner, w.k.kB, 'clinical.note', lock);
        locked();
        await held;
      });
      await isLocked;
      const forUpdate = (tx: Tx) =>
        tx.execute(sql`SELECT id FROM customers WHERE id = ${w.k.kB}::uuid FOR UPDATE`);
      try {
        const blocked = await failureOf(() =>
          withTenant(w.ta, async (tx) => {
            await tx.execute(sql`SET LOCAL lock_timeout = '300ms'`);
            await forUpdate(tx);
          }),
        );
        expect(sqlStateOf(blocked)).toBe('55P03');
      } finally {
        release();
        await first;
      }
      await withTenant(w.ta, async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '300ms'`);
        expect((await forUpdate(tx)).rows).toHaveLength(1);
      });
    },
  );
});

describe('effectiveConsent and requireConsent', () => {
  it('none: undefined and 409 CONSENT_REQUIRED', async () => {
    expect(await effective(w.k.kC)).toBeUndefined();
    expect(await failureOf(() => required(w.k.kC))).toEqual(consentRequired);
  });

  it('the latest row wins: granted returns the record, a later withdrawal ends it', async () => {
    const granted = await record(w.k.kSale, 'granted', 'mgrB');
    const found = await required(w.k.kSale);
    expect(found).toEqual({
      id: granted,
      status: 'granted',
      textVersion: 'v1',
      method: 'staff_attested',
      branchId: w.B,
      recordedBy: uid('mgrB'),
      recordedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    });
    expect(Math.abs(Date.parse(found.recordedAt) - Date.now())).toBeLessThan(60_000);
    const withdrawn = await record(w.k.kSale, 'withdrawn');
    expect(await effective(w.k.kSale)).toMatchObject({ id: withdrawn, status: 'withdrawn' });
    expect(await failureOf(() => required(w.k.kSale))).toEqual(consentRequired);
  });

  it('reads the merge lineage: a merged profile grants until the kept one withdraws', async () => {
    expect(await effective(w.k.kB)).toBeUndefined();
    const granted = await record(w.k.kMerged, 'granted');
    expect(await effective(w.k.kB)).toMatchObject({ id: granted, status: 'granted' });
    expect((await required(w.k.kB)).id).toBe(granted);
    // kC's lineage (kMerged2) does not include kMerged.
    expect(await effective(w.k.kC)).toBeUndefined();
    const withdrawn = await record(w.k.kB, 'withdrawn');
    expect(await effective(w.k.kB)).toMatchObject({ id: withdrawn, status: 'withdrawn' });
    expect(await failureOf(() => required(w.k.kB))).toEqual(consentRequired);
  });
});

describe('clinicalBranchCovered', () => {
  const covered = (key: Key, branchId: string) =>
    withTenant(w.ta, async (tx) =>
      clinicalBranchCovered(tx, uid(key), await permissionsOf(tx, uid(key)), branchId),
    );
  it('follows the customer.clinical.note scope over active branches', async () => {
    expect(await covered('ktvB', w.B)).toBe(true);
    expect(await covered('ktvB', w.C)).toBe(false);
    expect(await covered('mgrB', w.B)).toBe(true);
    expect(await covered('mgrB', w.C)).toBe(true); // S15-06a: customer.clinical.note at all
    expect(await covered('owner', w.C)).toBe(true);
    expect(await covered('owner', archived)).toBe(false);
    expect(await covered('saleB', w.B)).toBe(false);
    expect(await covered('owner', 'x')).toBe(false);
    expect(await covered('owner', uuidv7())).toBe(false);
  });
});
