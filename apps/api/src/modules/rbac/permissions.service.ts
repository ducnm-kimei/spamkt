// Effective permissions of a request's user (S1-08f; permissions.md §4.4, US-TEN-17; CLAUDE.md
// invariants 1-3): the entry point of the permission guard (S1-08h) and GET /api/me (S1-08i).
//
// The RBAC version in PostgreSQL (tenant revision, 0021, + database epoch) is the only authority.
// ONE statement per call reads it and, unless it EQUALS the cached entry's, the inputs in the same
// snapshot (loadEffectivePermissions), so a committed RBAC change is seen by the next call with or
// without the deletion of S1-08g, and a late write of an old loader is never served. Every call
// reads the DB: a DB failure propagates, nothing is served from Redis. The Redis read overlaps
// opening the transaction; the write after COMMIT is not awaited (write() never throws).
//
// Never inside a transaction (assertOutsideTx, TX_NESTED): values come from COMMITTED state only.
// Code that needs permissions inside its own transaction calls loadEffectivePermissions(tx, ...)
// and must not cache the result, nor tag an entry with lockRbacRevision's value (the revision
// BEFORE the transaction's changes, #244). Restores: see DB_EPOCH in permissions.repository.ts.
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

/** What one call's transaction found. */
type Outcome =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'cached'; readonly effective: EffectivePermissions }
  | { readonly kind: 'loaded'; readonly loaded: LoadedPermissions };

export class PermissionsService {
  constructor(
    private readonly cache: PermissionCache,
    private readonly db: TenantTransaction = withTenant,
  ) {}

  /** The current effective permissions of `userId` in `tenantId`, or undefined when the tenant has
   * no such user. Throws what the DB throws (never answers from Redis alone). */
  async effectivePermissions(
    tenantId: string,
    userId: string,
  ): Promise<EffectivePermissions | undefined> {
    assertOutsideTx();
    const reading = this.cache.read(tenantId, userId); // never rejects
    const result = await this.db(tenantId, async (tx): Promise<Outcome> => {
      const cached = await reading;
      const loaded = await loadEffectivePermissions(tx, userId, cached);
      if (loaded === UNCHANGED && cached !== undefined) {
        return { kind: 'cached', effective: cached.effective };
      }
      return loaded === undefined || loaded === UNCHANGED
        ? { kind: 'unknown' }
        : { kind: 'loaded', loaded };
    });
    switch (result.kind) {
      case 'unknown':
        return undefined;
      case 'cached':
        return result.effective;
      case 'loaded':
        void this.cache.write(tenantId, userId, result.loaded);
        return result.loaded.effective;
    }
  }
}
