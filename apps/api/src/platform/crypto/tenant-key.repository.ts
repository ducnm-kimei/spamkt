// Storage of tenant data-encryption keys (tenant_encryption_keys, architecture.md §8 decision 8).
// Transaction-only: every method takes the Tx of the caller's withTenant call and runs inside it,
// so key reads and writes commit or roll back with the caller's work. The repository never opens a
// connection, never calls withTenant (that would nest) and keeps no Tx, key or row between calls.
//
//   await withTenant(tenantId, (tx) => repo.appendVersion(tx, tenantId, wrap));
//
// Before any query each method checks that tenantId is the tenant of the transaction
// (app.tenant_id), so a caller cannot bind cryptographic context (AAD, S0-06c) to one tenant while
// RLS reads another tenant's rows. Database errors (DbAccessError TX_*, SQLSTATEs) propagate
// unchanged; only the repository's own checks raise TenantKeyError.
import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq, max, sql } from 'drizzle-orm';
import { z } from 'zod';
import { tenantEncryptionKeys, tenants } from '../../db/schema/index.js';
import type { Tx } from '../db/index.js';

const MESSAGES = {
  TENANT_KEY_CONTEXT_MISMATCH: 'the tenant id does not match the tenant of the transaction',
  TENANT_KEY_TENANT_MISSING: 'the tenant of the transaction does not exist',
  TENANT_KEY_INVALID_MATERIAL: 'the wrapped key material is invalid',
} as const;

/** Stable `code`; messages never include ids, key material or SQL. */
export class TenantKeyError extends Error {
  override readonly name = 'TenantKeyError';
  constructor(readonly code: keyof typeof MESSAGES) {
    super(MESSAGES[code]);
  }
}

/** One stored DEK version. wrappedDek is the wrapped (encrypted) DEK, never the plain key. */
export interface TenantKeyRecord {
  id: string;
  tenantId: string;
  keyVersion: number;
  masterKeyVersion: number;
  masterKeyKcv: string;
  wrappedDek: Buffer;
  createdAt: Date;
}

/** What the caller supplies for a new version, built once the version number is known. */
export interface WrappedKeyMaterial {
  masterKeyVersion: number;
  masterKeyKcv: string;
  wrappedDek: Buffer;
}

const tenantIdSchema = z.uuid();
const materialSchema = z.object({
  masterKeyVersion: z.number().int().min(1).max(2_147_483_647),
  masterKeyKcv: z.string().regex(/^[0-9a-f]{16}$/),
  wrappedDek: z.instanceof(Buffer).refine((b) => b.length > 0),
});

const columns = {
  id: tenantEncryptionKeys.id,
  tenantId: tenantEncryptionKeys.tenantId,
  keyVersion: tenantEncryptionKeys.keyVersion,
  masterKeyVersion: tenantEncryptionKeys.masterKeyVersion,
  masterKeyKcv: tenantEncryptionKeys.masterKeyKcv,
  wrappedDek: tenantEncryptionKeys.wrappedDekEnc,
  createdAt: tenantEncryptionKeys.createdAt,
};

@Injectable()
export class TenantKeyRepository {
  /** Every DEK version of the tenant, oldest first (key_version ascending). */
  async listVersions(tx: Tx, tenantId: string): Promise<TenantKeyRecord[]> {
    const id = await assertTenantContext(tx, tenantId);
    return tx
      .select(columns)
      .from(tenantEncryptionKeys)
      .where(eq(tenantEncryptionKeys.tenantId, id))
      .orderBy(asc(tenantEncryptionKeys.keyVersion));
  }

  /** The DEK of exactly `keyVersion`, or undefined; never another version. */
  async findVersion(
    tx: Tx,
    tenantId: string,
    keyVersion: number,
  ): Promise<TenantKeyRecord | undefined> {
    const id = await assertTenantContext(tx, tenantId);
    if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) return undefined;
    const [row] = await tx
      .select(columns)
      .from(tenantEncryptionKeys)
      .where(
        and(eq(tenantEncryptionKeys.tenantId, id), eq(tenantEncryptionKeys.keyVersion, keyVersion)),
      );
    return row;
  }

  /** The newest committed DEK version (the one new data is encrypted with), or undefined. */
  async latestVersion(tx: Tx, tenantId: string): Promise<TenantKeyRecord | undefined> {
    const id = await assertTenantContext(tx, tenantId);
    const [row] = await tx
      .select(columns)
      .from(tenantEncryptionKeys)
      .where(eq(tenantEncryptionKeys.tenantId, id))
      .orderBy(desc(tenantEncryptionKeys.keyVersion))
      .limit(1);
    return row;
  }

  /**
   * Locks the tenant row (SELECT … FOR UPDATE) until the caller's transaction ends. Every DEK
   * initialization or rotation of the tenant takes this lock first, so they run one at a time;
   * readers are not blocked. Rejects with TENANT_KEY_TENANT_MISSING when the tenant row is absent.
   */
  async lockTenant(tx: Tx, tenantId: string): Promise<void> {
    const id = await assertTenantContext(tx, tenantId);
    const rows = await tx
      .select({ id: tenants.id })
      .from(tenants)
      .where(eq(tenants.id, id))
      .for('update');
    if (rows.length !== 1) throw new TenantKeyError('TENANT_KEY_TENANT_MISSING');
  }

  /**
   * Adds the next DEK version (1 for the first key) under the tenant lock and returns it. `build`
   * receives that version number, so the wrapping can authenticate it, and runs while the lock is
   * held; a rejection from `build` propagates and nothing is inserted. Earlier versions are never
   * changed or removed.
   */
  async appendVersion(
    tx: Tx,
    tenantId: string,
    build: (keyVersion: number) => Promise<WrappedKeyMaterial>,
  ): Promise<TenantKeyRecord> {
    await this.lockTenant(tx, tenantId);
    const id = tenantId.toLowerCase();
    // A statement after the lock: under READ COMMITTED it sees every version committed before.
    const [current] = await tx
      .select({ latest: max(tenantEncryptionKeys.keyVersion) })
      .from(tenantEncryptionKeys)
      .where(eq(tenantEncryptionKeys.tenantId, id));
    const keyVersion = (current?.latest ?? 0) + 1;
    const material = materialSchema.safeParse(await build(keyVersion));
    if (!material.success) throw new TenantKeyError('TENANT_KEY_INVALID_MATERIAL');
    const { masterKeyVersion, masterKeyKcv, wrappedDek } = material.data;
    const [row] = await tx
      .insert(tenantEncryptionKeys)
      .values({
        tenantId: id,
        keyVersion,
        masterKeyVersion,
        masterKeyKcv,
        wrappedDekEnc: wrappedDek,
      })
      .returning(columns);
    return row!;
  }
}

/**
 * Checks that tenantId is a UUID equal to the transaction's app.tenant_id and returns it in
 * canonical (lower-case) form. current_setting has no missing_ok: without tenant context the query
 * fails instead of passing.
 */
async function assertTenantContext(tx: Tx, tenantId: string): Promise<string> {
  const parsed = tenantIdSchema.safeParse(tenantId);
  if (!parsed.success) throw new TenantKeyError('TENANT_KEY_CONTEXT_MISMATCH');
  const id = parsed.data.toLowerCase();
  const { rows } = await tx.execute<{ same: boolean }>(
    sql`SELECT current_setting('app.tenant_id')::uuid = ${id}::uuid AS same`,
  );
  if (rows[0]?.same !== true) throw new TenantKeyError('TENANT_KEY_CONTEXT_MISMATCH');
  return id;
}
