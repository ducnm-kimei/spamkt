// S26-02b (CLAUDE.md invariants 1, 4): a live status arms one avatar fetch per tenant per bucket,
// and a failing arm never loses the status, its history or the platform health copy.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { sessionStatusEventSchema } from '@spamkt/shared';
import { closeDatabase, withTenant } from '../../../src/platform/db/index.js';
import { harness, type IngestFixture } from '../../support/core-ingest.js';
import { platformHealthRow } from '../../support/platform-health.js';

const queue = vi.hoisted(() => ({ fail: false }));
vi.mock('../../../src/platform/queue/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/platform/queue/index.js')>();
  return {
    ...real,
    enqueue: (...args: Parameters<typeof real.enqueue>) => {
      if (queue.fail && args[1].type === 'channel.avatar_fetch')
        return Promise.reject(new Error('enqueue refused'));
      return real.enqueue(...args);
    },
  };
});

const h = harness();
afterEach(async () => {
  queue.fail = false;
  await h.stop();
});
afterAll(async () => {
  try {
    await h.cleanup();
  } finally {
    await closeDatabase();
  }
});

const status = (f: IngestFixture, at: string, state: 'connected' | 'disconnected' = 'connected') =>
  sessionStatusEventSchema.parse({ ...f, type: 'status', at, state, lastProbeAt: at });
async function dueAvatar(f: IngestFixture) {
  await withTenant(f.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO channel_avatars
      (tenant_id, id, channel_account_id, kind, external_id, source_url)
      VALUES (current_setting('app.tenant_id')::uuid, ${uuidv7()}, ${f.channelAccountId}, 'user',
        ${`u${uuidv7().replaceAll('-', '')}`}, 'https://s120-ava-talk.zadn.vn/a/b.jpg')`),
  );
}
const avatarJobs = (f: IngestFixture) =>
  withTenant(
    f.tenantId,
    async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`SELECT id FROM outbox_events
          WHERE event_type = 'queue.job' AND payload->>'type' = 'channel.avatar_fetch'`)
      ).rows,
  );

describe('status ingest arms the avatar fetch (S26-02b)', () => {
  it('writes one avatar_fetch job per bucket when a due avatar exists, none without one', async () => {
    const f = await h.fixture();
    const o = h.consume(f);
    await f.fake.inject(status(f, '2026-12-20T00:00:00.000Z'));
    await h.drained(f, o, 1);
    expect(await avatarJobs(f)).toHaveLength(0);
    await dueAvatar(f);
    await f.fake.inject(status(f, '2026-12-20T00:00:01.000Z', 'disconnected'));
    await h.drained(f, o, 2);
    await f.fake.inject(status(f, '2026-12-20T00:00:02.000Z'));
    await h.drained(f, o, 3);
    expect(await avatarJobs(f)).toHaveLength(1);
  });

  it('still writes status, history and the health copy when arming fails', async () => {
    const f = await h.fixture();
    await dueAvatar(f);
    queue.fail = true;
    const o = h.consume(f);
    await f.fake.inject(status(f, '2026-12-20T00:00:00.000Z'));
    await h.drained(f, o, 1);
    expect(await avatarJobs(f)).toHaveLength(0);
    const state = await withTenant(f.tenantId, async (tx) => ({
      account: (
        await tx.execute<{ session_state: string }>(
          sql`SELECT session_state FROM channel_accounts WHERE id = ${f.channelAccountId}`,
        )
      ).rows[0],
      history: (
        await tx.execute<{
          to_state: string;
        }>(sql`SELECT to_state FROM channel_account_status_events
          WHERE channel_account_id = ${f.channelAccountId}`)
      ).rows,
    }));
    expect(state.account?.session_state).toBe('connected');
    expect(state.history.map((r) => r.to_state)).toEqual(['connected']);
    expect((await platformHealthRow(f.channelAccountId))?.sessionState).toBe('connected');
  });
});
