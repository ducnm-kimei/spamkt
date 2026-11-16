import { afterAll, beforeAll, expect, it } from 'vitest';
import { fixture, json, withTenant, sql } from './appointments-write.fixture.js';
let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  f = await fixture();
});
afterAll(async () => {
  await f?.close();
});
it('serializes twenty final-slot POST requests: one success and nineteen SLOT_TAKEN, no deadlock', async () => {
  const results = await Promise.all(
    Array.from({ length: 20 }, () =>
      f.call('owner', 'POST', '/appointments', { ...f.body, status: 'confirmed' }),
    ),
  );
  expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  expect(
    results.filter((r) => r.status === 409 && json(r.text).code === 'SLOT_TAKEN'),
  ).toHaveLength(19);
  const id = json(results.find((r) => r.status === 200)!.text).id;
  const updates = await Promise.all(
    ['one', 'two'].map((internalNote) =>
      f.call('owner', 'PATCH', `/appointments/${id}`, { version: 1, internalNote }),
    ),
  );
  expect(updates.filter((r) => r.status === 200)).toHaveLength(1);
  expect(
    updates.filter((r) => r.status === 409 && json(r.text).code === 'VERSION_CONFLICT'),
  ).toHaveLength(1);
  const foreign = await withTenant(
    f.foreignTenant,
    async (tx) => (await tx.execute(sql`SELECT id FROM appointments`)).rows,
  );
  expect(foreign).toEqual([{ id: f.foreignAppointment }]);
});
it('serializes concurrent retries of one idempotency key', async () => {
  const body = {
    ...f.body,
    startsAt: new Date(new Date(f.body.startsAt).getTime() + 7200000).toISOString(),
  };
  const replies = await Promise.all(
    Array.from({ length: 5 }, () => f.call('sale', 'POST', '/appointments', body, 'same-race-key')),
  );
  expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
  expect(new Set(replies.map((r) => json(r.text).id)).size).toBe(1);
});
it('serializes two frame changes carrying the same version', async () => {
  const startsAt = new Date(new Date(f.body.startsAt).getTime() + 4 * 3600000).toISOString();
  const created = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    startsAt,
    status: 'confirmed',
  });
  expect(created.status, created.text).toBe(200);
  const id = json(created.text).id;
  const results = await Promise.all(
    [5, 6].map((hours) =>
      f.call('owner', 'PATCH', `/appointments/${id}`, {
        version: 1,
        startsAt: new Date(new Date(f.body.startsAt).getTime() + hours * 3600000).toISOString(),
      }),
    ),
  );
  expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  expect(
    results.filter((r) => r.status === 409 && json(r.text).code === 'VERSION_CONFLICT'),
  ).toHaveLength(1);
});
