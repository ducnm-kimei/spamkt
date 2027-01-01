// S36-01a; CLAUDE.md invariant 2, permissions.md §2 (call.answer, Q-108, Q-110). The calls a user may
// see and answer: those of the branches their `call.answer` covers. AND it with the query's own
// filters, inside withTenant.
import { type EffectivePermissions, scopeOf } from '@spamkt/shared';
import type { SQL } from 'drizzle-orm';
import { calls } from '../../db/schema/index.js';
import { scopePredicate, type ScopedResource } from '../rbac/scope-sql.js';

export const CALL_RESOURCE: ScopedResource = { branchId: calls.branchId };

export const callScopeWhere = (p: EffectivePermissions, userId: string): SQL =>
  scopePredicate(CALL_RESOURCE, { userId, scope: scopeOf(p, 'call.answer') });
