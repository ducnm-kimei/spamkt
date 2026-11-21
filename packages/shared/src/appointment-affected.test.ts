import { expect, it } from 'vitest';
import { affectedAppointmentsQuerySchema } from './appointment-affected.ts';

it.each([
  ['empty query', {}, true],
  ['unknown key', { foo: '1' }, false],
  ['reversed dates', { from: '2026-01-02', to: '2026-01-01' }, false],
  ['31 inclusive days', { from: '2026-01-02', to: '2026-02-01' }, true],
  ['32 inclusive days', { from: '2026-01-02', to: '2026-02-02' }, false],
  ['impossible date', { from: '2026-02-30' }, false],
  ['same day', { from: '2026-03-01', to: '2026-03-01' }, true],
])('validates %s', (_label, query, valid) => {
  expect(affectedAppointmentsQuerySchema.safeParse(query).success).toBe(valid);
});
