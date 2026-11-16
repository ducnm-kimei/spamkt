import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { appointmentScopeWhere } from '../../src/modules/booking/appointment-scope.js';

describe('appointmentScopeWhere', () => {
  it.each([
    [{ all: true, branchIds: [], assigned: false, own: false }, 'all'],
    [
      {
        all: false,
        branchIds: ['00000000-0000-7000-8000-000000000001'],
        assigned: false,
        own: false,
      },
      'branch',
    ],
    [{ all: false, branchIds: [], assigned: true, own: false }, 'assigned'],
    [{ all: false, branchIds: [], assigned: false, own: true }, 'own'],
  ])('builds the %s scope predicate', (scope, kind) => {
    const predicate = appointmentScopeWhere({
      userId: '00000000-0000-7000-8000-000000000002',
      scope,
    });
    const query = sql`SELECT a.id FROM appointments a WHERE ${predicate}`;
    const compiled = new PgDialect().sqlToQuery(query);
    if (kind === 'all') expect(compiled.sql).not.toContain('branch_id');
    if (kind === 'branch') expect(compiled.sql).toContain('branch_id');
    if (kind === 'assigned') expect(compiled.sql).toContain('customer_assignees');
    if (kind === 'assigned') expect(compiled.sql).toContain('merged_into_id');
    if (kind === 'own') expect(compiled.sql).toContain('performer_user_id');
  });
});
