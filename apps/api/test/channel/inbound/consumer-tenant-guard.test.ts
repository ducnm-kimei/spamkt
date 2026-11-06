// S2-19d (D5): a negative proof of the core ingest tenant guard (CLAUDE.md invariants 1 and 4).
// `crossTenantLeaks` feeds forged stream records straight to an ingest processor and reports every
// leak: an `ack`, or any new messages / channel_events_raw / conversations row in a tenant the
// records involve (the header's, the payload's, the account's: a processor writes only inside
// withTenant(record.tenantId) and RLS, so no other tenant can receive a row). The real
// createIngestProcessor leaks nothing. A processor that trusts the payload's tenant and account
// instead of the stream's (exactly the missing "the account belongs to the tenant" check), built here
// around the real one, leaks: so removing that check turns this file red. No production seam.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type InboundMessage, ZALO_CORE_GROUP, zaloEventsStreamKey } from '@spamkt/shared';
import { eventually } from '@spamkt/shared/testing/eventually';
import { closeDatabase, withTenant } from '../../../src/platform/db/index.js';
import type { IngestOutcome } from '../../../src/modules/channel/inbound/core-consumer.js';
import { createIngestProcessor } from '../../../src/modules/channel/inbound/ingest.js';
import type { StreamRecord } from '../../../src/modules/channel/inbound/stream-record.js';
import { messageHandler } from '../../../src/modules/chat/inbound/message-ingest.js';
import { harness, type IngestFixture, message } from '../../support/core-ingest.js';

type Process = (record: StreamRecord) => Promise<IngestOutcome>;
/** a, b: accounts of tenants A and B; removed: a removed account of a third tenant. */
type Fixtures = { a: IngestFixture; b: IngestFixture; removed: IngestFixture };
type Leak = { case: string; outcome: string; grew: string[] };

const h = harness();
let fx: Fixtures;
beforeAll(async () => {
  const [a, b, removed] = [await h.fixture(), await h.fixture(), await h.fixture()];
  await withTenant(removed.tenantId, (tx) =>
    tx.execute(sql`UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped',
      removed_at = now() WHERE id = ${removed.channelAccountId}`),
  );
  fx = { a, b, removed };
});
afterAll(async () => {
  try {
    await h.stop();
    await h.cleanup();
  } finally {
    await closeDatabase();
  }
});

let seq = 0;
/** A record as parseStreamRecord returns it: `account` names the stream (and the header's
 * channel_account_id, which must match it), `tenantId` the header's tenant_id. */
function record(input: {
  account: string;
  tenantId: string;
  kind: 'event' | 'raw';
  payload: Record<string, unknown>;
}): StreamRecord {
  const ms = Date.now();
  return {
    streamKey: zaloEventsStreamKey(input.account),
    id: `${ms}-${seq++}`,
    streamAt: new Date(ms),
    channelAccountId: input.account,
    tenantId: input.tenantId,
    appendId: uuidv7(),
    kind: input.kind,
    eventType: input.kind === 'event' ? 'message' : null,
    rawAppendId: null,
    payload: input.payload,
  };
}
const json = (m: InboundMessage) => JSON.parse(JSON.stringify(m)) as Record<string, unknown>;

/** The forged records, fresh ids on every call. */
function forgedCases({ a, b, removed }: Fixtures, unknownTenant: string) {
  const event = (account: string, tenantId: string, payload: InboundMessage) =>
    record({ account, tenantId, kind: 'event', payload: json(payload) });
  return [
    // (i) the stream and header of account B (tenant B), a payload naming tenant A and account A.
    { name: 'i', record: event(b.channelAccountId, b.tenantId, message(a)) },
    // (ii) header tenant A on the stream of account B (payload consistent with the header).
    {
      name: 'ii',
      record: event(
        b.channelAccountId,
        a.tenantId,
        message(a, { channelAccountId: b.channelAccountId }),
      ),
    },
    // (ii-raw) the same as a raw record (no scope in its payload): only the account lookup guards it.
    {
      name: 'ii-raw',
      record: record({
        account: b.channelAccountId,
        tenantId: a.tenantId,
        kind: 'raw',
        payload: { listener: 'message', payload: { data: { msgId: uuidv7() } } },
      }),
    },
    // (iii) a tenant that does not exist, on the stream of account A.
    {
      name: 'iii',
      record: event(a.channelAccountId, unknownTenant, message(a, { tenantId: unknownTenant })),
    },
    // (iv) the stream of a removed account, a payload naming tenant A and account A.
    { name: 'iv', record: event(removed.channelAccountId, removed.tenantId, message(a)) },
  ];
}

/** messages / channel_events_raw / conversations rows per tenant, as spa_app under RLS. */
async function footprint(tenants: Record<string, string>): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [label, tenantId] of Object.entries(tenants)) {
    const counts = await withTenant(tenantId, async (tx) => {
      const result = await tx.execute<{ messages: number; raw: number; conversations: number }>(
        sql`SELECT (SELECT count(*)::int FROM messages) AS messages,
          (SELECT count(*)::int FROM channel_events_raw) AS raw,
          (SELECT count(*)::int FROM conversations) AS conversations`,
      );
      return result.rows[0]!;
    });
    for (const [table, n] of Object.entries(counts)) out[`${label}:${table}`] = n;
  }
  return out;
}
const tenantsOf = (f: Fixtures, unknownTenant: string) => ({
  A: f.a.tenantId,
  B: f.b.tenantId,
  removed: f.removed.tenantId,
  unknown: unknownTenant,
});

async function crossTenantLeaks(process: Process, fixtures: Fixtures): Promise<Leak[]> {
  const unknownTenant = uuidv7();
  const tenants = tenantsOf(fixtures, unknownTenant);
  const leaks: Leak[] = [];
  for (const forged of forgedCases(fixtures, unknownTenant)) {
    const before = await footprint(tenants);
    const outcome = await process(forged.record);
    const after = await footprint(tenants);
    const grew = Object.keys(after).filter((key) => after[key]! > (before[key] ?? 0));
    if (outcome.kind === 'ack' || grew.length > 0)
      leaks.push({
        case: forged.name,
        outcome: outcome.kind === 'ack' ? 'ack' : `${outcome.kind}:${outcome.code}`,
        grew,
      });
  }
  return leaks;
}

const real: Process = createIngestProcessor({ message: messageHandler });
/** The broken guard: the payload's tenant and account replace the stream's. */
const payloadTrusting =
  (inner: Process): Process =>
  (r) => {
    const payload = r.payload as { tenantId?: unknown; channelAccountId?: unknown };
    if (typeof payload.tenantId !== 'string' || typeof payload.channelAccountId !== 'string')
      return inner(r);
    return inner({
      ...r,
      tenantId: payload.tenantId.toLowerCase(),
      channelAccountId: payload.channelAccountId.toLowerCase(),
    });
  };

describe('core ingest tenant guard', () => {
  it('the real processor leaks nothing for any forged record', async () => {
    expect(await crossTenantLeaks(real, fx)).toEqual([]);
  });

  it('the real processor refuses each forged record with its own code, before any write', async () => {
    const outcomes: [string, IngestOutcome][] = [];
    for (const forged of forgedCases(fx, uuidv7()))
      outcomes.push([forged.name, await real(forged.record)]);
    expect(outcomes).toEqual([
      ['i', { kind: 'dead', code: 'scope_mismatch' }],
      ['ii', { kind: 'dead', code: 'account_not_found' }],
      ['ii-raw', { kind: 'dead', code: 'account_not_found' }],
      ['iii', { kind: 'dead', code: 'account_not_found' }],
      ['iv', { kind: 'dead', code: 'scope_mismatch' }],
    ]);
  });

  it('a processor without the account-belongs-to-tenant check is caught leaking (negative proof)', async () => {
    const leaks = await crossTenantLeaks(payloadTrusting(real), fx);
    expect(leaks.length).toBeGreaterThan(0);
    expect(leaks.map((l) => l.case)).toEqual(['i', 'iv']);
    for (const leak of leaks)
      expect(leak).toMatchObject({
        outcome: 'ack',
        grew: expect.arrayContaining(['A:messages', 'A:conversations']),
      });
  });

  it('the real consumer dead-letters case (i) as scope_mismatch and writes nothing', async () => {
    const tenants = tenantsOf(fx, uuidv7());
    const before = await footprint(tenants);
    const forged = message(fx.a);
    const outcomes = h.consume(fx.b);
    // Header and stream of account B (tenant B); the payload names tenant A and account A.
    await fx.b.streams.appendEvent(fx.b, forged, null);
    await eventually(async () => expect(await h.redis.xlen(fx.b.streams.deadLetterKey)).toBe(1));
    const [entry] = await h.redis.xrange(fx.b.streams.deadLetterKey, '-', '+');
    const fields = entry![1];
    const dead = Object.fromEntries(
      Array.from({ length: fields.length / 2 }, (_, i) => [fields[2 * i], fields[2 * i + 1]]),
    );
    expect(dead).toMatchObject({
      error_code: 'scope_mismatch',
      channel_account_id: fx.b.channelAccountId,
      claimed_tenant_id: fx.b.tenantId,
      source_stream: zaloEventsStreamKey(fx.b.channelAccountId),
    });
    expect(outcomes).toEqual(['dead']);
    expect(
      (
        (await h.redis.xpending(zaloEventsStreamKey(fx.b.channelAccountId), ZALO_CORE_GROUP)) as [
          number,
        ]
      )[0],
    ).toBe(0);
    expect(await footprint(tenants)).toEqual(before);
    for (const secret of [forged.text!, forged.senderName!, forged.senderUid!])
      expect(h.logs.join('')).not.toContain(secret);
  });
});
