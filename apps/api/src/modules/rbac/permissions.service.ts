// Effective permissions of a request's user (S1-08f; permissions.md §4.4, US-TEN-17; CLAUDE.md
// invariants 1-3). The one entry point the permission guard (S1-08h) and GET /api/me (S1-08i) use.
//
// Freshness: the tenant's durable RBAC revision in PostgreSQL (rbac_revisions, 0021) is the only
// authority. A Redis entry (PermissionCache) is served only when its revision EQUALS the revision
// read from the DB in this call; otherwise (miss, mismatch, malformed entry, Redis down or slow) the
// permissions are computed from the DB, in one statement whose snapshot also yields the revision
// they are tagged with (loadEffectivePermissions, S1-08d). A committed RBAC change advances the
// revision in its own transaction, so the next call after COMMIT observes it, with or without the
// post-commit deletion of S1-08g. An old loader that writes late tags its entry with the revision
// it read, which can never become current again (sequence values are never reused): readers
// reject it.
//
// Fail closed on the DB: every call reads PostgreSQL. If the DB fails, the error propagates (the
// problem filter maps DbAccessError to its sanitized status) and nothing is served from Redis.
//
// Never inside a transaction: the call opens its own withTenant transaction and refuses to run
// inside one (TX_NESTED). Values are only ever computed from COMMITTED state, never from an
// RBAC-changing transaction's uncommitted rows. Code that needs permissions inside its own
// transaction calls loadEffectivePermissions(tx, userId) directly and must not cache the result.
// Do not tag a cache entry with lockRbacRevision's value either: it is the revision BEFORE the
// transaction's own changes (#244).
import type { EffectivePermissions } from '@spamkt/shared';
import { assertOutsideTx, type Tx, withTenant } from '../../platform/db/index.js';
import type { PermissionCache } from './permission-cache.js';
import { loadEffectivePermissions, readRbacRevision } from './permissions.repository.js';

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
    const cached = await this.cache.read(tenantId, userId);
    const result = await this.db(tenantId, async (tx) => {
      if (cached !== undefined && (await readRbacRevision(tx)) === cached.revision) {
        return { fromCache: true, ...cached };
      }
      const loaded = await loadEffectivePermissions(tx, userId);
      return loaded && { fromCache: false, ...loaded };
    });
    if (result === undefined) return undefined;
    if (!result.fromCache) {
      // After COMMIT of the read-only transaction; a failed write only costs the next call a load.
      await this.cache.write(tenantId, userId, {
        revision: result.revision,
        effective: result.effective,
      });
    }
    return result.effective;
  }
}
