import { expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { rejectTransitionSchema } from '../../src/modules/booking/appointment-transition-dto.js';
import { transitionScopeWhere } from '../../src/modules/booking/appointment-transition.service.js';

it('reject schema refuses the system-only expiry code', () => {
  expect(
    rejectTransitionSchema.safeParse({ version: 1, reasonCode: 'proposal_expired' }).success,
  ).toBe(false);
});
it('performer-only access without an action scope compiles to false, never empty SQL', () => {
  const scope = transitionScopeWhere('00000000-0000-4000-8000-000000000001', {
    scopes: [],
    performerMay: true,
    allowed: true,
  });
  expect(new PgDialect().sqlToQuery(scope).sql).toBe('false');
});
