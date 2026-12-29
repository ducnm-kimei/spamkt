// S7-11a: serial campaign-report benchmark and index-plan guard over the requested data volume.
// S35-02: also the recipient counts and totals report, with one message lookup per sent recipient.
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BOOKING_ATTRIBUTION_SQL,
  campaignReportRows,
  campaignTotals,
} from '../../src/modules/campaign/campaign-report.repository.js';
import { effectiveOf } from '../../src/modules/booking/booking-access.js';
import {
  CAMPAIGN_PROJECTION,
  campaignRowOf,
} from '../../src/modules/campaign/campaign.repository.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

afterAll(closeDatabase);

class Rollback extends Error {}
const percentile = (times: readonly number[], p: number) =>
  [...times].sort((a, b) => a - b)[Math.ceil(times.length * p) - 1]!;
type PlanNode = Record<string, unknown>;
function nodesOf(value: unknown): PlanNode[] {
  if (Array.isArray(value)) return value.flatMap(nodesOf);
  if (value === null || typeof value !== 'object') return [];
  const node = value as PlanNode;
  return [node, ...Object.values(node).flatMap(nodesOf)];
}
async function explain(tx: Tx, query: SQL) {
  const { rows } = await tx.execute<{ 'QUERY PLAN': unknown }>(sql`EXPLAIN (FORMAT JSON) ${query}`);
  const nodes = nodesOf(rows[0]!['QUERY PLAN']).filter((n) => typeof n['Node Type'] === 'string');
  return {
    indexes: nodes.flatMap((n) => (typeof n['Index Name'] === 'string' ? [n['Index Name']] : [])),
    sequential: nodes.flatMap((n) => (n['Node Type'] === 'Seq Scan' ? [n['Relation Name']] : [])),
  };
}

/** Runs `query` and returns the plan of its correlated message lookups. */
async function messageLookups(tx: Tx, query: SQL) {
  const { rows } = await tx.execute<{ 'QUERY PLAN': unknown }>(
    sql`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${query}`,
  );
  const scansOf = (value: unknown) =>
    nodesOf(value).filter((n) => String(n['Relation Name'] ?? '').startsWith('messages'));
  const subPlans = (value: unknown) =>
    nodesOf(value).filter((n) => n['Parent Relationship'] === 'SubPlan' && scansOf(n).length > 0);
  const plan = rows[0]!['QUERY PLAN'];
  const executed = scansOf(plan).filter((n) => Number(n['Actual Loops']) > 0);
  return {
    // Innermost only: the recipient-count SubPlan of a campaign row contains the message lookup.
    subPlans: subPlans(plan).filter((n) => subPlans(n).length === 1).length,
    partitions: new Set(executed.map((n) => n['Relation Name'])).size,
    loops: executed.reduce((sum, n) => sum + Number(n['Actual Loops']), 0),
    nodeTypes: [...new Set(executed.map((n) => n['Node Type']))],
    indexConds: executed.map((n) => String(n['Index Cond'])),
  };
}

describe('campaign report over 5,000 recipients, 3,500 links and 1,200 appointments', () => {
  it('uses report indexes and stays below 300 ms p95 for 20 executions', async () => {
    const w = await transitionWorld();
    try {
      const campaignId = (await w.create('ma')).id;
      const accountRows = await w.rows<{
        account: string;
      }>(sql`SELECT channel_account_id::text AS account
        FROM campaigns WHERE id = ${campaignId}::uuid`);
      const account = accountRows[0]!.account;
      const serviceId = uuidv7();
      // One instant for every message and its recipient (the lookup key), just before the bookings.
      const sentAt = new Date(Date.now() - 1000).toISOString();
      await asOwnerTenant(w.tenant, async (client) => {
        await client.query(
          `INSERT INTO services (id, tenant_id, name, duration_minutes)
           VALUES ($1, $2, $3, 60)`,
          [serviceId, w.tenant, `Campaign report perf ${serviceId}`],
        );
        await client.query(
          'INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES ($1, $2, $3)',
          [w.tenant, w.A, serviceId],
        );
        await client.query(
          `INSERT INTO branch_performers (tenant_id, branch_id, user_id)
           VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [w.tenant, w.A, w.actors.owner.userId],
        );
        await client.query(
          `INSERT INTO customers (id, tenant_id, source)
           SELECT md5($1::text || ':customer:' || n::text)::uuid,
             current_setting('app.tenant_id')::uuid, 'manual'
           FROM generate_series(1, 5000) AS n`,
          [w.tenant],
        );
        await client.query(
          `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
              thread_type, thread_id, status, status_at, last_message_at)
           SELECT md5($1::text || ':conversation:' || n::text)::uuid,
             current_setting('app.tenant_id')::uuid, $2, $3::uuid,
             md5($1::text || ':customer:' || n::text)::uuid, 'user', 'campaign-report-' || n,
             'open', now(), now() FROM generate_series(1, 5000) AS n`,
          [w.tenant, w.A, account],
        );
        await client.query(
          `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id,
              customer_id, conversation_id, status, message_id, message_sent_at, queued_at, decided_at,
              replied_at)
           SELECT md5($1::text || ':recipient:' || n::text)::uuid,
             current_setting('app.tenant_id')::uuid, $2::uuid, $3::uuid,
             md5($1::text || ':customer:' || n::text)::uuid,
             md5($1::text || ':conversation:' || n::text)::uuid, 'sent',
             md5($1::text || ':message:' || n::text)::uuid, $4::timestamptz, now(), now(),
             CASE WHEN n % 5 = 0 THEN $4::timestamptz END
           FROM generate_series(1, 5000) AS n`,
          [w.tenant, campaignId, account, sentAt],
        );
        // Every tenth send has an unknown result.
        await client.query(
          `INSERT INTO messages (id, tenant_id, sent_at, conversation_id, channel_account_id,
              direction, origin, msg_type, content_kind, text, external_message_id, send_status,
              received_at)
           SELECT md5($1::text || ':message:' || n::text)::uuid,
             current_setting('app.tenant_id')::uuid, $3::timestamptz,
             md5($1::text || ':conversation:' || n::text)::uuid, $2::uuid, 'outbound', 'campaign',
             'webchat', 'text', 'campaign report perf', gen_random_uuid(),
             CASE WHEN n % 10 = 0 THEN 'unknown' ELSE 'sent' END, $3::timestamptz
           FROM generate_series(1, 5000) AS n`,
          [w.tenant, account, sentAt],
        );
        await client.query(
          `INSERT INTO booking_links (id, tenant_id, customer_id, branch_id, conversation_id,
              purpose, token_digest, expires_at, created_by, campaign_id)
           SELECT md5($1::text || ':link:' || n::text)::uuid,
             current_setting('app.tenant_id')::uuid,
             md5($1::text || ':customer:' || n::text)::uuid, $2,
             md5($1::text || ':conversation:' || n::text)::uuid, 'booking',
             sha256(convert_to('campaign-report:' || n, 'UTF8')), now() + interval '6 days',
             $3::uuid, $4::uuid FROM generate_series(1, 3500) AS n`,
          [w.tenant, w.A, w.actors.ma.userId, campaignId],
        );
        await client.query(
          `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
              performer_user_id, starts_at, ends_at, blocked_until, status, source, booking_link_id,
              consent_text_version, consented_at)
           SELECT md5($1::text || ':appointment:' || n::text)::uuid,
             current_setting('app.tenant_id')::uuid,
             md5($1::text || ':customer:' || n::text)::uuid, $2, $3::uuid, $4::uuid,
             now() + interval '1 day', now() + interval '1 day 1 hour',
             now() + interval '1 day 1 hour', 'completed', 'booking_link',
             md5($1::text || ':link:' || n::text)::uuid, 'v1', now()
           FROM generate_series(1, 1200) AS n`,
          [w.tenant, w.A, serviceId, w.actors.owner.userId],
        );
      });
      const run = withTenant(w.tenant, async (tx) => {
        await tx.execute(sql`SET LOCAL synchronous_commit = off`);
        await tx.execute(sql`SET LOCAL statement_timeout = 0`);
        const range = sql`campaign_id = ${campaignId}::uuid`;
        const plans = await Promise.all([
          explain(
            tx,
            sql`SELECT step_no, status, reason_code, count(*)::int,
              count(replied_at)::int FROM campaign_recipients WHERE ${range} GROUP BY 1,2,3`,
          ),
          explain(
            tx,
            sql`SELECT bl.id FROM booking_links bl WHERE bl.campaign_id = ${campaignId}::uuid`,
          ),
          explain(
            tx,
            sql`SELECT r.step_no ${BOOKING_ATTRIBUTION_SQL} AND bl.campaign_id = ${campaignId}::uuid`,
          ),
        ]);
        for (const [plan, expected] of [
          [plans[0]!, 'campaign_recipients_campaign_step_status_idx'],
          [plans[1]!, 'booking_links_campaign_idx'],
          [plans[2]!, 'appointments_booking_link_idx'],
        ] as const)
          expect(plan.indexes).toContain(expected);
        for (const plan of plans) expect(plan.sequential).not.toContain('campaign_recipients');
        for (const plan of plans) expect(plan.sequential).not.toContain('booking_links');
        for (const plan of plans) expect(plan.sequential).not.toContain('appointments');

        const times: number[] = [];
        for (let i = 0; i < 20; i++) {
          const started = performance.now();
          const result = await campaignReportRows(tx, campaignId, undefined);
          expect(result.recipients.reduce((sum, row) => sum + row.n, 0)).toBe(5000);
          expect(result.bookings.reduce((sum, row) => sum + row.bookings, 0)).toBe(1200);
          times.push(performance.now() - started);
        }
        // S35-02: recipient counts and totals derive `unknown` from the message, once per recipient.
        const permissions = await effectiveOf(tx, w.actors.owner.userId);
        const window = {
          start: new Date(Date.parse(sentAt) - 3_600_000).toISOString(),
          end: new Date(Date.parse(sentAt) + 3_600_000).toISOString(),
        };
        let totalsQuery: SQL | undefined;
        const recording = {
          execute: (query: SQL) => {
            totalsQuery = query;
            return tx.execute(query);
          },
        } as unknown as Tx;
        const totals = () =>
          campaignTotals(recording, permissions, w.actors.owner.userId, undefined, window);
        const projection = sql`SELECT ${CAMPAIGN_PROJECTION} FROM campaigns
          WHERE campaigns.id = ${campaignId}::uuid`;

        const projectionTimes: number[] = [];
        const totalsTimes: number[] = [];
        for (let i = 0; i < 20; i++) {
          let started = performance.now();
          const row = await campaignRowOf(tx, projection);
          projectionTimes.push(performance.now() - started);
          expect(row?.recipientCounts).toEqual({
            pending: 0,
            queued: 0,
            sent: 4500,
            unknown: 500,
            failed: 0,
            skipped: 0,
          });
          started = performance.now();
          const result = await totals();
          totalsTimes.push(performance.now() - started);
          expect(result).toMatchObject({
            sent: 4500,
            unknown: 500,
            replied: 500,
            bookings: 1200,
            bookingsCompleted: 1200,
          });
        }
        for (const query of [projection, totalsQuery!]) {
          const lookup = await messageLookups(tx, query);
          expect(lookup.subPlans).toBe(1);
          expect(lookup.loops).toBe(5000);
          expect(lookup.partitions).toBe(1);
          for (const type of lookup.nodeTypes) expect(type).toMatch(/^Index (Only )?Scan$/);
          for (const cond of lookup.indexConds) {
            expect(cond).toContain('id = ');
            expect(cond).toContain('sent_at = ');
          }
        }

        throw new Rollback(
          JSON.stringify({
            p95: percentile(times, 0.95),
            projectionP95: percentile(projectionTimes, 0.95),
            totalsP95: percentile(totalsTimes, 0.95),
            plans,
          }),
        );
      });
      const outcome = await run.then(
        () => undefined,
        (error: unknown) => error,
      );
      if (!(outcome instanceof Rollback))
        throw outcome instanceof Error ? outcome : new Error('TRANSACTION_NOT_ROLLED_BACK');
      const measured = JSON.parse(outcome.message) as {
        p95: number;
        projectionP95: number;
        totalsP95: number;
      };
      console.info(
        'campaign report / recipient counts / totals p95 ms',
        measured.p95,
        measured.projectionP95,
        measured.totalsP95,
      );
      expect(measured.p95).toBeLessThan(300);
      expect(measured.projectionP95).toBeLessThan(300);
      expect(measured.totalsP95).toBeLessThan(300);
    } finally {
      await w.close();
    }
  }, 600_000);
});
