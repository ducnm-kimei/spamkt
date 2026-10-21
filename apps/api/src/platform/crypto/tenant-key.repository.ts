// Storage of tenant data-encryption keys (tenant_encryption_keys, architecture.md §8 decision 8)
// and of the one blind-index root key per tenant (tenant_index_keys, S0-06e).
// Transaction-only: every method takes the Tx of the caller's withTenant call and runs inside it,
// so key reads and writes commit or roll back with the caller's work. The repository never opens a
// connection, never calls withTenant (that would nest) and keeps no Tx, key or row between calls:
// `await withTenant(tenantId, (tx) => repo.appendVersion(tx, tenantId, wrap))`.
// Before any query each method checks that tenantId is the tenant of the transaction
// (app.tenant_id), so a caller cannot bind cryptographic context (AAD, S0-06c) to one tenant while
// RLS reads another tenant's rows. Query failures never escape as driver errors, whose message
// holds the SQL and parameters (tenant id, KCV, wrapped DEK bytes): see toTenantKeyError.
import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq, max, sql } from 'drizzle-orm';
import { z } from 'zod';
import { tenantEncryptionKeys, tenantIndexKeys, tenants } from '../../db/schema/index.js';
import { MAX_MASTER_KEY_VERSION } from '../config/crypto.js';
import {
  ADVISORY_LOCK_NAMESPACE,
  DbAccessError,
  sqlStateOf,
  tenantIdSchema,
  type Tx,
} from '../db/index.js';

const MESSAGES = {
  TENANT_KEY_CONTEXT_MISMATCH: 'the tenant id does not match the tenant of the transaction',
  TENANT_KEY_TENANT_MISSING: 'the tenant of the transaction does not exist',
  TENANT_KEY_INVALID_MATERIAL: 'the wrapped key material is invalid',
  TENANT_KEY_DB_FAILED: 'a tenant key query failed',
} as const;

/**
 * Stable `code`, plus the SQLSTATE when a query failed; messages never include ids, key material or
 * SQL, and the driver error is not kept (not even as `cause`, which loggers serialize).
 */
export class TenantKeyError extends Error {
  override readonly name = 'TenantKeyError';
  constructor(
    readonly code: keyof typeof MESSAGES,
    readonly sqlState?: string,
  ) {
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
  dekKcv: string; // dekCheckValue of the plain DEK, immutable: compare it after unwrap
  createdAt: Date;
}

/** What the caller supplies for a new version, built once the version number is known. */
export interface WrappedKeyMaterial {
  masterKeyVersion: number;
  masterKeyKcv: string;
  wrappedDek: Buffer;
  dekKcv: string;
}

/** key_version and master_key_version are int4; the config caps master-key versions at the same max. */
const INT4_MAX = MAX_MASTER_KEY_VERSION;
const materialSchema = z.object({
  masterKeyVersion: z.number().int().min(1).max(INT4_MAX),
  masterKeyKcv: z.string().regex(/^[0-9a-f]{16}$/),
  wrappedDek: z.instanceof(Buffer).refine((b) => b.length > 0),
  dekKcv: z.string().regex(/^[0-9a-f]{16}$/),
});

/** The stored blind-index root key of a tenant, still wrapped: never the plain key. */
export interface TenantIndexKeyRecord {
  id: string;
  tenantId: string;
  masterKeyVersion: number;
  masterKeyKcv: string;
  wrappedIndexKey: Buffer;
  indexKeyKcv: string; // KCV of the plain index key, immutable: compare it after unwrap
  createdAt: Date;
}

/** What the caller supplies for a tenant's index key, built only when none exists yet. */
export interface WrappedIndexKeyMaterial {
  masterKeyVersion: number;
  masterKeyKcv: string;
  wrappedIndexKey: Buffer;
  indexKeyKcv: string;
}

const indexMaterialSchema = z.object({
  masterKeyVersion: z.number().int().min(1).max(INT4_MAX),
  masterKeyKcv: z.string().regex(/^[0-9a-f]{16}$/),
  wrappedIndexKey: z.instanceof(Buffer).refine((b) => b.length > 0),
  indexKeyKcv: z.string().regex(/^[0-9a-f]{16}$/),
});

const indexColumns = {
  id: tenantIndexKeys.id,
  tenantId: tenantIndexKeys.tenantId,
  masterKeyVersion: tenantIndexKeys.masterKeyVersion,
  masterKeyKcv: tenantIndexKeys.masterKeyKcv,
  wrappedIndexKey: tenantIndexKeys.wrappedIndexKeyEnc,
  indexKeyKcv: tenantIndexKeys.indexKeyKcv,
  createdAt: tenantIndexKeys.createdAt,
};

const columns = {
  id: tenantEncryptionKeys.id,
  tenantId: tenantEncryptionKeys.tenantId,
  keyVersion: tenantEncryptionKeys.keyVersion,
  masterKeyVersion: tenantEncryptionKeys.masterKeyVersion,
  masterKeyKcv: tenantEncryptionKeys.masterKeyKcv,
  wrappedDek: tenantEncryptionKeys.wrappedDekEnc,
  dekKcv: tenantEncryptionKeys.dekKcv,
  createdAt: tenantEncryptionKeys.createdAt,
};

@Injectable()
export class TenantKeyRepository {
  /** Every DEK version of the tenant, oldest first (key_version ascending). */
  async listVersions(tx: Tx, tenantId: string): Promise<TenantKeyRecord[]> {
    const id = await assertTenantContext(tx, tenantId);
    return query(() =>
      tx
        .select(columns)
        .from(tenantEncryptionKeys)
        .where(eq(tenantEncryptionKeys.tenantId, id))
        .orderBy(asc(tenantEncryptionKeys.keyVersion)),
    );
  }

  /**
   * The DEK of exactly `keyVersion`, or undefined; never another version. A version outside
   * 1..2_147_483_647 (int4) returns undefined after the tenant check and without a key lookup, so
   * it cannot abort the transaction.
   */
  async findVersion(
    tx: Tx,
    tenantId: string,
    keyVersion: number,
  ): Promise<TenantKeyRecord | undefined> {
    const id = await assertTenantContext(tx, tenantId);
    if (!Number.isInteger(keyVersion) || keyVersion < 1 || keyVersion > INT4_MAX) return undefined;
    const [row] = await query(() =>
      tx
        .select(columns)
        .from(tenantEncryptionKeys)
        .where(
          and(
            eq(tenantEncryptionKeys.tenantId, id),
            eq(tenantEncryptionKeys.keyVersion, keyVersion),
          ),
        ),
    );
    return row;
  }

  /**
   * The newest DEK version visible to this transaction (the one new data is encrypted with), or
   * undefined. That includes a version this transaction appended and has not committed yet. It is
   * a plain READ COMMITTED read without the tenant lock, so a concurrent rotation may commit a newer
   * version right after it returns.
   */
  async latestVersion(tx: Tx, tenantId: string): Promise<TenantKeyRecord | undefined> {
    const id = await assertTenantContext(tx, tenantId);
    const [row] = await query(() =>
      tx
        .select(columns)
        .from(tenantEncryptionKeys)
        .where(eq(tenantEncryptionKeys.tenantId, id))
        .orderBy(desc(tenantEncryptionKeys.keyVersion))
        .limit(1),
    );
    return row;
  }

  /**
   * Takes the tenant's key-version lock until the caller's transaction ends and returns the
   * canonical tenant id. Every DEK initialization or rotation and every index-key creation of the
   * tenant takes it first, so they run one at a time; readers are not blocked. It is a
   * transaction-scoped advisory lock (namespace TENANT_KEY_VERSION, hashtext of the id), not a row
   * lock on tenants: FK checks
   * (FOR KEY SHARE on the tenant row) and other writers never wait for it, and it needs no UPDATE
   * privilege on tenants. A hash collision only makes two tenants wait for each other. Rejects
   * with TENANT_KEY_TENANT_MISSING when the tenant row is absent.
   */
  async lockTenant(tx: Tx, tenantId: string): Promise<string> {
    const id = await assertTenantContext(tx, tenantId);
    // EXISTS reads the snapshot taken before the lock wait; a later deletion fails the insert (23503).
    const { rows } = await query(() =>
      tx.execute<{ found: boolean }>(
        sql`SELECT EXISTS (SELECT 1 FROM ${tenants} WHERE ${tenants.id} = ${id}::uuid) AS found
            FROM pg_advisory_xact_lock(${ADVISORY_LOCK_NAMESPACE.TENANT_KEY_VERSION}::int4, hashtext(${id}))`,
      ),
    );
    if (rows[0]?.found !== true) throw new TenantKeyError('TENANT_KEY_TENANT_MISSING');
    return id;
  }

  /**
   * Adds the next DEK version (1 for the first key) under the tenant lock and returns it. `build`
   * receives that version number, so the wrapping can authenticate it, and runs while the lock is
   * held; a rejection from `build` propagates and nothing is inserted. Earlier versions are never
   * changed or removed. If the tenant row is deleted while this call waits for the lock, the
   * insert's foreign-key violation (23503) rejects with TENANT_KEY_TENANT_MISSING; the caller's
   * transaction is then aborted. Any other query failure rejects with TENANT_KEY_DB_FAILED.
   */
  async appendVersion(
    tx: Tx,
    tenantId: string,
    build: (keyVersion: number) => Promise<WrappedKeyMaterial>,
  ): Promise<TenantKeyRecord> {
    const id = await this.lockTenant(tx, tenantId);
    // A statement after the lock: under READ COMMITTED it sees every version committed before.
    const [current] = await query(() =>
      tx
        .select({ latest: max(tenantEncryptionKeys.keyVersion) })
        .from(tenantEncryptionKeys)
        .where(eq(tenantEncryptionKeys.tenantId, id)),
    );
    const keyVersion = (current?.latest ?? 0) + 1;
    const material = materialSchema.safeParse(await build(keyVersion));
    if (!material.success) throw new TenantKeyError('TENANT_KEY_INVALID_MATERIAL');
    const { masterKeyVersion, masterKeyKcv, wrappedDek, dekKcv } = material.data;
    const [row] = await query(() =>
      tx
        .insert(tenantEncryptionKeys)
        .values({
          tenantId: id,
          keyVersion,
          masterKeyVersion,
          masterKeyKcv,
          wrappedDekEnc: wrappedDek,
          dekKcv,
        })
        .returning(columns),
    );
    return row!;
  }

  /**
   * The tenant's blind-index key, or undefined when it has none. A plain read: it never takes the
   * tenant lock and never writes, so it runs in a READ ONLY transaction.
   */
  async findIndexKey(tx: Tx, tenantId: string): Promise<TenantIndexKeyRecord | undefined> {
    const id = await assertTenantContext(tx, tenantId);
    const [row] = await query(() =>
      tx.select(indexColumns).from(tenantIndexKeys).where(eq(tenantIndexKeys.tenantId, id)),
    );
    return row;
  }

  /**
   * Returns the tenant's index key, creating it first when there is none. Reads first without the
   * lock (as findIndexKey), so when the key exists it takes no lock, never calls `build` and never
   * needs the master key. Only when it is missing does it take the same tenant lock as
   * appendVersion and reread in a statement after the lock (under READ COMMITTED it sees a key
   * committed while this call waited). An existing key always wins: its material is never replaced
   * by `build`'s. Otherwise `build` runs under the lock, so it must not call a KeyProvider/KMS; a
   * rejection propagates and nothing is inserted. `created` tells which case happened. Errors as in
   * appendVersion.
   */
  async ensureIndexKey(
    tx: Tx,
    tenantId: string,
    build: () => Promise<WrappedIndexKeyMaterial>,
  ): Promise<{ key: TenantIndexKeyRecord; created: boolean }> {
    const found = await this.findIndexKey(tx, tenantId);
    if (found) return { key: found, created: false };
    const id = await this.lockTenant(tx, tenantId);
    const existing = await this.findIndexKey(tx, id);
    if (existing) return { key: existing, created: false };
    const material = indexMaterialSchema.safeParse(await build());
    if (!material.success) throw new TenantKeyError('TENANT_KEY_INVALID_MATERIAL');
    const { masterKeyVersion, masterKeyKcv, wrappedIndexKey, indexKeyKcv } = material.data;
    const [row] = await query(() =>
      tx
        .insert(tenantIndexKeys)
        .values({
          tenantId: id,
          masterKeyVersion,
          masterKeyKcv,
          wrappedIndexKeyEnc: wrappedIndexKey,
          indexKeyKcv,
        })
        .returning(indexColumns),
    );
    return { key: row!, created: true };
  }
}

/** foreign_key_violation: the only foreign key of both key tables references tenants. */
const FOREIGN_KEY_VIOLATION = '23503';

/**
 * What a repository query rejects with: DbAccessError and TenantKeyError unchanged; otherwise a new
 * TenantKeyError with only the SQLSTATE (TENANT_KEY_TENANT_MISSING for a foreign-key violation,
 * else TENANT_KEY_DB_FAILED), so the driver error with its SQL and parameters is dropped.
 */
export function toTenantKeyError(error: unknown): Error {
  if (error instanceof DbAccessError || error instanceof TenantKeyError) return error;
  // Drizzle wraps whatever the guarded client throws, including withTenant's TX_* errors.
  const cause = (error as { cause?: unknown } | undefined)?.cause;
  if (cause instanceof DbAccessError) return cause;
  const state = sqlStateOf(error);
  const code =
    state === FOREIGN_KEY_VIOLATION ? 'TENANT_KEY_TENANT_MISSING' : 'TENANT_KEY_DB_FAILED';
  return new TenantKeyError(code, state);
}

/** Runs one query (a Drizzle builder is awaited here) and maps its failure with toTenantKeyError. */
async function query<T>(run: () => PromiseLike<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw toTenantKeyError(error);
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
  const id = parsed.data.toLowerCase(); // canonical form for queries and the returned id
  const { rows } = await query(() =>
    tx.execute<{ same: boolean }>(
      sql`SELECT current_setting('app.tenant_id')::uuid = ${id}::uuid AS same`,
    ),
  );
  if (rows[0]?.same !== true) throw new TenantKeyError('TENANT_KEY_CONTEXT_MISMATCH');
  return id;
}
