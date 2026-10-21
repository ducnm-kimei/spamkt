// S0-08a2: relayBatch, the outbox relay's only database operation, running as spa_relay against the
// Compose Postgres (CLAUDE.md invariants 1, 4 and 8).
//
// The relay claims the oldest pending events of every tenant, and other suites leave pending rows
// behind (nobody may delete outbox rows). So this file is a *.serial.test.ts: the root Vitest config
// runs it after every other project, alone, and each test first drains whatever is pending (as the
// relay would). Its batches therefore claim exactly the rows the test made.
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import {
  closeDatabase,
  closeOutboxRelay,
  type OutboxEvent,
  OutboxRelayError,
  openOutboxRelay,
  RELAY_BATCH_MAX,
  relayBatch,
  type RelayPublisher,
  withTenant,
} from '../../src/platform/db/index.js';
import { failureOf, onRelayConnection, sqlState } from '../support/db.js';

interface Fixture {
  tenantId: string;
  events: string[];
}

/** A fresh tenant with `count` pending events (one transaction, so id order is claim order). */
async function tenantWithEvents(count: number, tenantId = uuidv7()): Promise<Fixture> {
  const events = Array.from({ length: count }, () => uuidv7());
  await withTenant(tenantId, async (tx) => {
    await tx.insert(schema.tenants).values({ id: tenantId, tenantId, name: 'Spa relay API' });
    for (const [n, id] of events.entries()) {
      await tx.execute(sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
        VALUES (${id}, ${tenantId}, 'tenant.updated', 1, ${JSON.stringify({ n })}::jsonb)`);
    }
  });
  return { tenantId, events };
}

/** Event ids of the given tenants that are published, in claim order. */
async function publishedIds(...fixtures: Fixture[]): Promise<string[]> {
  const rows = await onRelayConnection((q) =>
    q(
      `SELECT id FROM outbox_events WHERE tenant_id = ANY($1::uuid[]) AND published_at IS NOT NULL
        ORDER BY created_at, id`,
      [fixtures.map((f) => f.tenantId)],
    ),
  );
  return rows.map((r) => r.id as string);
}

const publishAll: RelayPublisher = async (events) => ({ published: events.map((e) => e.id) });

/** Publishes every pending event, so a test's batches see only the rows it makes. */
async function drain(): Promise<void> {
  while ((await relayBatch(RELAY_BATCH_MAX, publishAll)).claimed > 0);
}
const codeOf = (error: unknown) => (error as OutboxRelayError).code;

describe('relayBatch lifecycle and limits', () => {
  it('rejects RELAY_CLOSED before openOutboxRelay and after closeOutboxRelay', async () => {
    let called = false;
    const publish: RelayPublisher = async () => ((called = true), { published: [] });
    const before = await failureOf(() => relayBatch(1, publish));
    expect(before).toBeInstanceOf(OutboxRelayError);
    expect(codeOf(before)).toBe('RELAY_CLOSED');
    openOutboxRelay();
    await closeOutboxRelay();
    await closeOutboxRelay(); // idempotent
    expect(codeOf(await failureOf(() => relayBatch(1, publish)))).toBe('RELAY_CLOSED');
    expect(called).toBe(false);
  });

  it.each([0, -1, 1.5, Number.NaN, RELAY_BATCH_MAX + 1, Number.POSITIVE_INFINITY])(
    'rejects limit %s before touching the database',
    async (limit) => {
      openOutboxRelay();
      try {
        expect(codeOf(await failureOf(() => relayBatch(limit, publishAll)))).toBe(
          'RELAY_LIMIT_INVALID',
        );
      } finally {
        await closeOutboxRelay();
      }
    },
  );
});

describe('relayBatch as spa_relay', () => {
  beforeAll(() => openOutboxRelay());
  beforeEach(drain);
  afterAll(async () => {
    await closeOutboxRelay();
    await closeDatabase();
  });

  it('claims pending events of two tenants oldest first, publishes typed rows and marks them', async () => {
    // The later tenant gets the lower id: a tenant-leading order would serve it first.
    const [lowId, highId] = [uuidv7(), uuidv7()];
    const first = await tenantWithEvents(2, highId);
    const second = await tenantWithEvents(3, lowId);
    let seen: readonly OutboxEvent[] = [];
    const result = await relayBatch(5, async (events) => {
      seen = events;
      return { published: events.map((e) => e.id) };
    });
    expect(result).toEqual({ claimed: 5, published: 5 });
    // Oldest first, whatever the tenant ids: first's transaction committed before second's began.
    expect(seen.map((e) => [e.tenantId, e.id])).toEqual([
      ...first.events.map((id) => [first.tenantId, id]),
      ...second.events.map((id) => [second.tenantId, id]),
    ]);
    expect(seen[0]).toEqual({
      id: first.events[0],
      tenantId: first.tenantId,
      eventType: 'tenant.updated',
      payloadVersion: 1,
      payload: { n: 0 },
      createdAt: expect.any(Date) as Date,
    });
    expect(Object.isFrozen(seen)).toBe(true);
    expect(await publishedIds(first, second)).toEqual([...first.events, ...second.events]);
  });

  it('claims at most `limit` rows, the first in claim order', async () => {
    const fixture = await tenantWithEvents(3);
    expect(await relayBatch(2, publishAll)).toEqual({ claimed: 2, published: 2 });
    expect(await publishedIds(fixture)).toEqual(fixture.events.slice(0, 2));
  });

  it('marks nothing when the publisher fails, and keeps its error text out', async () => {
    const fixture = await tenantWithEvents(2);
    const error = await failureOf(() =>
      relayBatch(2, async () => {
        throw new Error('redis said sentinel-Publisher-Secret');
      }),
    );
    expect(codeOf(error)).toBe('RELAY_PUBLISH_FAILED');
    expect(`${inspect(error)} ${JSON.stringify(error)}`).not.toContain('sentinel');
    expect(await publishedIds(fixture)).toEqual([]);
    // The rolled-back rows are claimable again.
    expect(await relayBatch(2, publishAll)).toEqual({ claimed: 2, published: 2 });
    expect(await publishedIds(fixture)).toEqual(fixture.events);
  });

  it('marks only the ids the publisher returns (partial success)', async () => {
    const fixture = await tenantWithEvents(3);
    const [one, , three] = fixture.events as [string, string, string];
    const result = await relayBatch(3, async () => ({ published: [one, three, one] }));
    expect(result).toEqual({ claimed: 3, published: 2 });
    expect(await publishedIds(fixture)).toEqual([one, three]);
  });

  it.each([
    ['an id outside the batch', () => ({ published: [randomUUID()] })],
    ['a malformed result', () => ({ published: 'all' })],
    ['no result', () => undefined],
  ])('rolls back on %s', async (_, result) => {
    const fixture = await tenantWithEvents(2);
    const publish = (async () => result()) as unknown as RelayPublisher;
    expect(codeOf(await failureOf(() => relayBatch(2, publish)))).toBe('RELAY_RESULT_INVALID');
    expect(await publishedIds(fixture)).toEqual([]);
  });

  it('locks claimed rows FOR NO KEY UPDATE: a foreign key check (FOR KEY SHARE) is not blocked', async () => {
    const fixture = await tenantWithEvents(1);
    const lockRow = (mode: string) =>
      onRelayConnection((q) =>
        q(`SELECT id FROM outbox_events WHERE id = $1 FOR ${mode} NOWAIT`, [fixture.events[0]]),
      );
    let keyShare: unknown;
    let update: unknown;
    await relayBatch(1, async (events) => {
      keyShare = await lockRow('KEY SHARE');
      update = await sqlState(lockRow('UPDATE'));
      return { published: events.map((e) => e.id) };
    });
    expect(keyShare).toEqual([{ id: fixture.events[0] }]);
    expect(update).toBe('55P03'); // the row is locked, just not against key share
  });

  it('two concurrent batches claim disjoint rows (FOR UPDATE SKIP LOCKED)', async () => {
    const fixture = await tenantWithEvents(4);
    let secondClaimed!: () => void;
    const secondDone = new Promise<void>((resolve) => (secondClaimed = resolve));
    const claims: string[][] = [];
    // The first batch holds its row locks until the second one has claimed its own rows.
    const first = relayBatch(2, async (events) => {
      claims.push(events.map((e) => e.id));
      await secondDone;
      return { published: events.map((e) => e.id) };
    });
    await new Promise((resolve) => setTimeout(resolve, 200)); // let the first batch claim
    const second = relayBatch(2, async (events) => {
      claims.push(events.map((e) => e.id));
      secondClaimed();
      return { published: events.map((e) => e.id) };
    });
    expect(await Promise.all([first, second])).toEqual([
      { claimed: 2, published: 2 },
      { claimed: 2, published: 2 },
    ]);
    expect(claims).toEqual([fixture.events.slice(0, 2), fixture.events.slice(2)]);
    expect(await publishedIds(fixture)).toEqual(fixture.events);
  });

  it('claims through outbox_events_relay_claim_idx (oldest first, no sort)', async () => {
    // CLAIM_SQL of outbox-relay.ts (not exported). With a handful of rows the planner would rightly
    // pick a sequential scan, so scans and sorts are discouraged to show which index serves the order.
    const plan = await onRelayConnection(async (q) => {
      await q('SET enable_seqscan = off');
      await q('SET enable_sort = off');
      const rows = await q(`EXPLAIN (COSTS OFF)
        SELECT id, tenant_id, event_type, payload_version, payload, created_at
          FROM outbox_events WHERE published_at IS NULL
          ORDER BY created_at, id LIMIT 10 FOR NO KEY UPDATE SKIP LOCKED`);
      return rows.map((r) => r['QUERY PLAN'] as string).join('\n');
    });
    expect(plan).toContain('Index Scan using outbox_events_relay_claim_idx on outbox_events');
    expect(plan).toContain('LockRows');
    expect(plan).not.toMatch(/Sort/);
  });

  it('marks a row committed after the batch began (published_at is the statement time)', async () => {
    // The relay's transaction can start (BEGIN) before a writer's transaction that commits before the
    // claim: that row's created_at is later than the relay's now(). The policy needs
    // published_at >= created_at, so the mark must use the statement time, as MARK_SQL does.
    await onRelayConnection(async (q) => {
      await q('BEGIN');
      await q('SELECT now()'); // the transaction start is now fixed
      const late = await tenantWithEvents(1);
      const mark = (stamp: string) =>
        q(
          `UPDATE outbox_events SET published_at = ${stamp}
            WHERE tenant_id = $1 AND id = $2 AND published_at IS NULL RETURNING id`,
          [late.tenantId, late.events[0]],
        );
      await q('SAVEPOINT s');
      expect(await sqlState(mark('now()'))).toBe('42501');
      await q('ROLLBACK TO SAVEPOINT s');
      expect(await mark('statement_timestamp()')).toEqual([{ id: late.events[0] }]);
      await q('COMMIT');
    });
  });

  it('reports a database failure as RELAY_DB_FAILED without driver text or credentials', async () => {
    const saved = process.env.DB_RELAY_PASSWORD;
    await closeOutboxRelay();
    process.env.DB_RELAY_PASSWORD = 'sentinel-Wrong-Relay-Password';
    openOutboxRelay();
    try {
      const error = await failureOf(() => relayBatch(1, publishAll));
      expect(error).toBeInstanceOf(OutboxRelayError);
      expect(codeOf(error)).toBe('RELAY_DB_FAILED');
      expect((error as OutboxRelayError).sqlState).toBe('28P01');
      const text = `${String(error)} ${inspect(error)} ${JSON.stringify(error)}`;
      for (const leak of ['sentinel', 'spa_relay', 'password authentication', 'outbox_events']) {
        expect(text).not.toContain(leak);
      }
    } finally {
      await closeOutboxRelay();
      process.env.DB_RELAY_PASSWORD = saved;
      openOutboxRelay();
    }
  });
});
