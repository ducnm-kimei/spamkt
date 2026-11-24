// S6-08b: simultaneous transitions on one campaign: one success, one VERSION_CONFLICT, one history row.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { codeOf } from '../support/session-http.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

let w: Awaited<ReturnType<typeof transitionWorld>>;
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});

const race = async (action: 'pause' | 'cancel', to: string) => {
  const d = await w.create('ma');
  await w.force(d.id, 'running');
  const replies = await Promise.all(
    (['owner', 'ma'] as const).map((key) =>
      w.call(key, 'POST', `/campaigns/${d.id}/${action}`, { version: 1 }),
    ),
  );
  expect(replies.map(codeOf).sort()).toEqual(['200', '409 VERSION_CONFLICT']);
  const rows = await w.rows(
    sql`SELECT 1 FROM campaign_status_history WHERE campaign_id = ${d.id}::uuid AND to_status = ${to}`,
  );
  expect(rows).toHaveLength(1);
};

it('serializes two pauses of the same version', async () => {
  await race('pause', 'paused');
});

it('serializes two cancels of the same version', async () => {
  await race('cancel', 'cancelled');
});
