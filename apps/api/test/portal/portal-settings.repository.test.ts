import type { Scope } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { branches, services, users } from '../../src/db/schema/index.js';
import * as repo from '../../src/modules/portal/portal-settings.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
const settings = {
  enabled: true,
  displayName: 'Spa',
  intro: null,
  primaryColor: '#b6457f',
  logoKey: null,
  coverKey: null,
  showPrices: false,
  senderChannelAccountId: null,
  visitReminderText: null,
  consentTextVersion: null,
  termsVersion: null,
  clinicalDefaultPhotosVisible: true,
  clinicalDefaultNotesVisible: false,
};
const branchValues = {
  published: true,
  publicPhoneE164: '+84912345678',
  zaloUrl: 'https://zalo.me/spa',
  sortOrder: 2,
};
const serviceValues = { published: true, publicDescription: 'Public description', sortOrder: 1 };

async function fixture() {
  const tenantId = await createTestTenant();
  const userId = uuidv7(),
    branchId = uuidv7(),
    secondBranchId = uuidv7(),
    serviceId = uuidv7(),
    senderId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx
      .insert(users)
      .values({ id: userId, tenantId, fullName: 'Owner', email: `${userId}@example.test` });
    await tx.insert(branches).values([
      { id: branchId, tenantId, name: 'Alpha' },
      { id: secondBranchId, tenantId, name: 'beta' },
    ]);
    await tx.insert(services).values({
      id: serviceId,
      tenantId,
      name: 'Service',
      durationMinutes: 30,
      description: 'Internal description',
    });
    await tx.execute(sql`INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, created_by)
      VALUES (${senderId}, ${tenantId}, ${branchId}, 'zalo_personal', ${userId})`);
  });
  const access = (
    scope: Scope | undefined = { all: true, branchIds: [], assigned: false, own: false },
  ) => ({ userId, scope });
  return { tenantId, userId, branchId, secondBranchId, serviceId, senderId, access };
}

describe('portal settings repository', () => {
  it('allows foreign-key key-share locks while serializing publication writers', async () => {
    const f = await fixture();
    let releaseLock!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockReady!: () => void;
    let lockFailed!: (error: unknown) => void;
    const locked = new Promise<void>((resolve, reject) => {
      lockReady = resolve;
      lockFailed = reject;
    });
    const holder = withTenant(f.tenantId, async (tx) => {
      expect(await repo.findBranch(tx, f.access(), f.branchId, true)).toBeDefined();
      lockReady();
      await released;
    });
    void holder.catch(lockFailed);
    try {
      await locked;
      const shared = await withTenant(f.tenantId, (other) =>
        other.execute<{ id: string }>(sql`SELECT id FROM branches
          WHERE id = ${f.branchId}::uuid FOR KEY SHARE NOWAIT`),
      );
      expect(shared.rows).toEqual([{ id: f.branchId }]);
      let error: unknown = await withTenant(f.tenantId, (other) =>
        other.execute(sql`SELECT id FROM branches
          WHERE id = ${f.branchId}::uuid FOR NO KEY UPDATE NOWAIT`),
      ).then(
        () => undefined,
        (rejection: unknown) => rejection,
      );
      while (error instanceof Error && error.cause !== undefined) error = error.cause;
      expect(error).toMatchObject({ code: '55P03' });
    } finally {
      releaseLock();
      await holder;
    }
  });
  it('inserts once and rejects stale updates without changing the row', async () => {
    const f = await fixture();
    await withTenant(f.tenantId, async (tx) => {
      expect(await repo.findSettings(tx, true)).toBeUndefined();
      expect(await repo.insertSettings(tx, settings, f.userId)).toEqual({
        ...settings,
        version: 1,
      });
      expect(
        await repo.insertSettings(tx, { ...settings, displayName: 'Lost' }, f.userId),
      ).toBeUndefined();
      const saved = await repo.updateSettings(tx, { ...settings, displayName: 'New' }, 1, f.userId);
      expect(saved).toEqual({ ...settings, displayName: 'New', version: 2 });
      expect(await repo.updateSettings(tx, settings, 1, f.userId)).toBeUndefined();
      expect(await repo.findSettings(tx, false)).toEqual(saved);
    });
    const other = await fixture();
    await withTenant(other.tenantId, async (tx) => {
      expect(await repo.findSettings(tx, false)).toBeUndefined();
      expect(await repo.updateSettings(tx, settings, 2, other.userId)).toBeUndefined();
    });
  });
  it('scopes active branches and gives absent publications version zero', async () => {
    const f = await fixture(),
      other = await fixture();
    await withTenant(f.tenantId, async (tx) => {
      const all = await repo.listBranches(tx, f.access());
      expect(all.map((b) => b.branchId)).toEqual([f.branchId, f.secondBranchId]);
      expect(all[0]).toEqual({
        branchId: f.branchId,
        name: 'Alpha',
        version: 0,
        published: false,
        publicPhoneE164: null,
        zaloUrl: null,
        sortOrder: 0,
      });
      const scoped = f.access({
        all: false,
        branchIds: [f.branchId.toUpperCase()],
        assigned: false,
        own: false,
      });
      expect((await repo.listBranches(tx, scoped)).map((b) => b.branchId)).toEqual([f.branchId]);
      expect(await repo.findBranch(tx, scoped, f.secondBranchId, true)).toBeUndefined();
      expect(await repo.findBranch(tx, f.access(), other.branchId, false)).toBeUndefined();
      expect(await repo.findBranch(tx, f.access(), 'malformed', true)).toBeUndefined();
      expect(await repo.listBranches(tx, { userId: f.userId, scope: undefined })).toEqual([]);
      expect(
        await repo.listBranches(
          tx,
          f.access({ all: false, branchIds: [other.branchId], assigned: false, own: false }),
        ),
      ).toEqual([]);
    });
  });
  it('version-checks branch publication creation and updates, and accepts upper-case ids', async () => {
    const f = await fixture();
    await withTenant(f.tenantId, async (tx) => {
      const saved = await repo.upsertBranch(
        tx,
        f.branchId.toUpperCase(),
        branchValues,
        0,
        f.userId,
      );
      expect(saved).toMatchObject({ ...branchValues, version: 1 });
      expect(await repo.upsertBranch(tx, f.branchId, branchValues, 0, f.userId)).toBeUndefined();
      expect(
        await repo.upsertBranch(tx, f.branchId, { ...branchValues, published: false }, 1, f.userId),
      ).toMatchObject({ published: false, version: 2 });
      expect(await repo.upsertBranch(tx, f.branchId, branchValues, 1, f.userId)).toBeUndefined();
      expect(await repo.findBranch(tx, f.access(), f.branchId.toUpperCase(), true)).toMatchObject({
        branchId: f.branchId,
        published: false,
        version: 2,
      });
    });
  });
  it('projects private service descriptions separately and version-checks publications', async () => {
    const f = await fixture();
    await withTenant(f.tenantId, async (tx) => {
      expect(await repo.findService(tx, f.serviceId.toUpperCase())).toMatchObject({
        serviceId: f.serviceId,
        description: 'Internal description',
        publicDescription: null,
        version: 0,
      });
      expect(await repo.upsertService(tx, f.serviceId, serviceValues, 0, f.userId)).toMatchObject({
        ...serviceValues,
        version: 1,
      });
      expect(await repo.upsertService(tx, f.serviceId, serviceValues, 0, f.userId)).toBeUndefined();
      expect(
        await repo.upsertService(
          tx,
          f.serviceId,
          { ...serviceValues, published: false },
          1,
          f.userId,
        ),
      ).toMatchObject({ published: false, version: 2 });
      expect(await repo.upsertService(tx, f.serviceId, serviceValues, 1, f.userId)).toBeUndefined();
      expect(await repo.listServices(tx)).toEqual([
        expect.objectContaining({ serviceId: f.serviceId, published: false, version: 2 }),
      ]);
    });
    const other = await fixture();
    await withTenant(other.tenantId, async (tx) => {
      expect(await repo.findService(tx, f.serviceId)).toBeUndefined();
      expect(
        await repo.upsertService(tx, f.serviceId, serviceValues, 2, other.userId),
      ).toBeUndefined();
      expect(
        await repo.upsertBranch(tx, f.branchId, branchValues, 2, other.userId),
      ).toBeUndefined();
    });
  });
  it('excludes archived branches and services even when published', async () => {
    const f = await fixture();
    await withTenant(f.tenantId, async (tx) => {
      await repo.upsertBranch(tx, f.branchId, branchValues, 0, f.userId);
      await repo.upsertService(tx, f.serviceId, serviceValues, 0, f.userId);
      await tx
        .update(branches)
        .set({ status: 'archived', archivedAt: new Date() })
        .where(eq(branches.id, f.branchId));
      await tx
        .update(services)
        .set({ status: 'archived', archivedAt: new Date() })
        .where(eq(services.id, f.serviceId));
      expect((await repo.listBranches(tx, f.access())).map((b) => b.branchId)).toEqual([
        f.secondBranchId,
      ]);
      expect(await repo.findBranch(tx, f.access(), f.branchId, false)).toBeUndefined();
      expect(await repo.listServices(tx)).toEqual([]);
      expect(await repo.findService(tx, f.serviceId)).toBeUndefined();
    });
  });
  it('reads sender state without exposing accounts of another tenant', async () => {
    const f = await fixture(),
      other = await fixture();
    await withTenant(f.tenantId, async (tx) => {
      expect(await repo.findSender(tx, f.senderId.toUpperCase())).toEqual({
        kind: 'zalo_personal',
        lifecycle: 'active',
        sessionState: 'qr_required',
      });
      expect(await repo.findSender(tx, other.senderId)).toBeUndefined();
    });
  });
});
