// Effective permissions of a request's user (S1-08f; permissions.md §4.4, US-TEN-17; CLAUDE.md
// invariants 1-3). The one entry point the permission guard (S1-08h) and GET /api/me (S1-08i) use.
//
// Freshness: the RBAC version in PostgreSQL (the tenant's durable revision in rbac_revisions, 0021,
// plus the database epoch that rules out revisions repeated after a restore) is the only
// authority. A Redis entry (PermissionCache) is served only when its version EQUALS the one read
// from the DB in this call. ONE statement does both: it reads the version and, only when it differs
// from the cached entry's (or there is none), the permission inputs, all in one snapshot, so the
// version a result is tagged with is exactly the one in force for it (loadEffectivePermissions,
// S1-08d). A committed RBAC change advances the revision in its own transaction, so the next call
// after COMMIT observes it, with or without the post-commit deletion of S1-08g. An old loader that
// writes late tags its entry with the version it read, which never becomes current again: readers
// reject it. Entries computed by other code (another catalogue or rules version) are misses
// (PERMISSION_CODE_VERSION).
//
// Fail closed on the DB: every call reads PostgreSQL. If the DB fails, the error propagates (the
// problem filter maps DbAccessError to its sanitized status) and nothing is served from Redis.
// Redis never slows a call by more than one bounded read: the read starts before the transaction
// opens and overlaps it, and the write after COMMIT is not awaited (it never throws).
//
// Never inside a transaction: the call opens its own withTenant transaction and refuses to run
// inside one (TX_NESTED). Values are only ever computed from COMMITTED state, never from an
// RBAC-changing transaction's uncommitted rows. Code that needs permissions inside its own
// transaction calls loadEffectivePermissions(tx, userId) directly and must not cache the result.
// Do not tag a cache entry with lockRbacRevision's value either: it is the revision BEFORE the
// transaction's own changes (#244).
//
// Restores: the epoch covers physical restores, PITR, failovers and recreated databases; a
// data-only restore into the running database requires flushing perm:* in Redis first (see
// DB_EPOCH in permissions.repository.ts).
import type { EffectivePermissions } from '@spamkt/shared';
import { assertOutsideTx, type Tx, withTenant } from '../../platform/db/index.js';
import type { PermissionCache } from './permission-cache.js';
import {
  type LoadedPermissions,
  loadEffectivePermissions,
  UNCHANGED,
} from './permissions.repository.js';

/** withTenant, or a stand-in with the same contract (tests). */
export type TenantTransaction = <T>(tenantId: string, fn: (tx: Tx) => Promise<T>) => Promise<T>;

export class PermissionsService {
  constructor(
    private readonly cache: PermissionCache,
    private readonly db: TenantTransaction = withTenant,
  ) {}

  /**
   * The current effective permissions of user `userId` in tenant `tenantId`, or undefined when the
   * tenant has no such user. Throws what the DB throws (never answers from Redis alone).
   */
  async effectivePermissions(
    tenantId: string,
    userId: string,
  ): Promise<EffectivePermissions | undefined> {
    assertOutsideTx();
    const reading = this.cache.read(tenantId, userId); // overlaps acquire + BEGIN; never rejects
    const result = await this.db(tenantId, async (tx): Promise<Outcome> => {
      const cached = await reading;
      if (cached === undefined) {
        const loaded = await loadEffectivePermissions(tx, userId);
        return loaded === undefined ? { kind: 'unknown' } : { kind: 'loaded', loaded };
      }
      const loaded = await loadEffectivePermissions(tx, userId, cached);
      if (loaded === UNCHANGED) return { kind: 'cached', effective: cached.effective };
      return loaded === undefined ? { kind: 'unknown' } : { kind: 'loaded', loaded };
    });
    switch (result.kind) {
      case 'unknown':
        return undefined;
      case 'cached':
        return result.effective;
      case 'loaded':
        // After COMMIT of the read-only transaction; not awaited: a failed write only costs the
        // next call a load, and write() reports failures instead of throwing.
        void this.cache.write(tenantId, userId, result.loaded);
        return result.loaded.effective;
    }
  }
}

/** What one call's transaction found. */
type Outcome =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'cached'; readonly effective: EffectivePermissions }
  | { readonly kind: 'loaded'; readonly loaded: LoadedPermissions };
