// S0-08a2: relayBatch, the outbox relay's only database operation, running as spa_relay against the
// Compose Postgres (CLAUDE.md invariants 1, 4 and 8).
//
// The relay claims pending rows of every tenant in (tenant_id, created_at, id) order, and other
// suites leave pending rows behind (nobody may delete outbox rows). So fixture tenants get ids that
// sort before every UUID v7 tenant and before the fixtures of earlier tests and runs (newer is
// lower), and every batch uses a limit no larger than the fresh rows of its own test: a batch only
// ever claims, locks and marks this file's rows, never those of a suite running in parallel.
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import { failureOf, onRelayConnection } from '../support/db.js';

let lastPrefix = Number.POSITIVE_INFINITY;
/** A tenant id below every UUID v7 tenant (0190… onwards) and below every earlier one made here. */
function earlyTenantId(): string {
  const now = 0x0100_0000_0000 - (Date.now() - 0x0190_0000_0000);
  lastPrefix = Math.min(now, lastPrefix - 1);
  const hex = lastPrefix.toString(16).padStart(12, '0');
  const r = randomUUID(); // random tail; r[19] already holds the RFC 4122 variant
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7${r.slice(15, 18)}-${r.slice(19, 23)}-${r.slice(24)}`;
}

interface Fixture {
  tenantId: string;
  events: string[];
}

/** A fresh tenant with `count` pending events (one transaction, so id order is claim order). */
async function tenantWithEvents(count: number, tenantId = earlyTenantId()): Promise<Fixture> {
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
        ORDER BY tenant_id, created_at, id`,
      [fixtures.map((f) => f.tenantId)],
    ),
  );
  return rows.map((r) => r.id as string);
}

const publishAll: RelayPublisher = async (events) => ({ published: events.map((e) => e.id) });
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
  afterAll(async () => {
    await closeOutboxRelay();
    await closeDatabase();
  });

  it('claims pending events of two tenants in order, publishes typed rows and marks them', async () => {
    const first = await tenantWithEvents(2);
    const second = await tenantWithEvents(3); // made later, so it sorts first
    let seen: readonly OutboxEvent[] = [];
    const result = await relayBatch(5, async (events) => {
      seen = events;
      return { published: events.map((e) => e.id) };
    });
    expect(result).toEqual({ claimed: 5, published: 5 });
    expect(seen.map((e) => [e.tenantId, e.id])).toEqual([
      ...second.events.map((id) => [second.tenantId, id]),
      ...first.events.map((id) => [first.tenantId, id]),
    ]);
    expect(seen[0]).toEqual({
      id: second.events[0],
      tenantId: second.tenantId,
      eventType: 'tenant.updated',
      payloadVersion: 1,
      payload: { n: 0 },
      createdAt: expect.any(Date) as Date,
    });
    expect(Object.isFrozen(seen)).toBe(true);
    expect(await publishedIds(second, first)).toEqual([...second.events, ...first.events]);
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
    await relayBatch(2, publishAll); // leave nothing of this test pending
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
