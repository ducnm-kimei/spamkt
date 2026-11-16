import { afterAll, beforeAll, expect, it } from 'vitest';
import { fixture, json } from './appointments-write.fixture.js';
let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  f = await fixture();
});
afterAll(async () => {
  await f?.close();
});
it('serializes simultaneous confirms: one success and one VERSION_CONFLICT', async () => {
  const created = await f.call('owner', 'POST', '/appointments', f.body);
  expect(created.status, created.text).toBe(200);
  const id = json(created.text).id;
  const replies = await Promise.all(
    [1, 2].map(() => f.call('owner', 'POST', `/appointments/${id}/confirm`, { version: 1 })),
  );
  expect(replies.filter((r) => r.status === 200)).toHaveLength(1);
  expect(
    replies.filter((r) => r.status === 409 && json(r.text).code === 'VERSION_CONFLICT'),
  ).toHaveLength(1);
});
