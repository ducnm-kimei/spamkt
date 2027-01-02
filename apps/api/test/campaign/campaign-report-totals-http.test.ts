// S7-11b: asymmetric branch totals over real HTTP, tenant isolation and aggregate-only output.
import { campaignTotalsReportSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { codeOf } from '../support/session-http.js';
import { type Key, transitionWorld } from './campaign-transitions.fixture.js';

let w: Awaited<ReturnType<typeof transitionWorld>>;
const DAY = 86_400_000;
const V = new Date(Date.now() - 3 * DAY).toISOString().slice(0, 10);
const onDay = (offset: number) =>
  new Date(Date.parse(`${V}T00:00:00Z`) + offset * DAY).toISOString().slice(0, 10);
const SENT = `${onDay(-1)}T17:00:00Z`; // 00:00 of V in Vietnam.
const CREATED = `${onDay(-1)}T17:30:00Z`; // V in Vietnam.
const RANGE = `from=${onDay(-6)}&to=${V}`;
const EMPTY = {
  sent: 0,
  unknown: 0,
  replied: 0,
  repliedRate: null,
  bookings: 0,
  bookingsCompleted: 0,
};

async function seed(
  key: 'ma' | 'mb' | 'foreign',
  campaignId: string,
  sent: number,
  bookings: number,
) {
  const tenant = key === 'foreign' ? w.otherTenant : w.tenant;
  await asOwnerTenant(tenant, async (c) => {
    const { rows } = await c.query<{ branch_id: string; channel_account_id: string }>(
      'SELECT branch_id, channel_account_id FROM campaigns WHERE id = $1',
      [campaignId],
    );
    const { branch_id: branch, channel_account_id: account } = rows[0]!;
    const service = uuidv7();
    const actor = w.actors[key].userId;
    await c.query('INSERT INTO services(id,tenant_id,name,duration_minutes) VALUES ($1,$2,$3,60)', [
      service,
      tenant,
      `PRIVATE-TOTALS-SERVICE-${service}`,
    ]);
    await c.query('INSERT INTO branch_services(tenant_id,branch_id,service_id) VALUES ($1,$2,$3)', [
      tenant,
      branch,
      service,
    ]);
    await c.query(
      `INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [tenant, branch, actor],
    );
    for (let i = 0; i < sent; i++) {
      const [customer, conversation, message, link] = Array.from({ length: 4 }, () => uuidv7());
      await c.query(
        `INSERT INTO customers(id,tenant_id,source,full_name)
        VALUES ($1,$2,'manual','PRIVATE-TOTALS-NAME')`,
        [customer, tenant],
      );
      if (key === 'ma' && i === 0)
        await c.query(
          `INSERT INTO customer_identities(id,tenant_id,customer_id,kind,value,value_bidx)
          VALUES ($1,$2,$3::uuid,'phone','+84912345999',sha256(convert_to($3::uuid::text,'UTF8')))`,
          [uuidv7(), tenant, customer],
        );
      await c.query(
        `INSERT INTO conversations(id,tenant_id,branch_id,channel_account_id,customer_id,
        thread_type,thread_id,status_at,last_message_at) VALUES ($1,$2,$3,$4,$5,'user',$6,now(),now())`,
        [conversation, tenant, branch, account, customer, `totals-${conversation}`],
      );
      await c.query(
        `INSERT INTO campaign_recipients(id,tenant_id,campaign_id,channel_account_id,
        customer_id,conversation_id,status,queued_at,decided_at,message_id,message_sent_at,replied_at)
        VALUES ($1,$2,$3,$4,$5,$6,'sent',now(),now(),$7,$8::timestamptz,
          CASE WHEN $9 THEN $8::timestamptz END)`,
        [uuidv7(), tenant, campaignId, account, customer, conversation, message, SENT, i === 0],
      );
      await c.query(
        `INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,
        direction,origin,msg_type,content_kind,text,external_message_id,send_status,received_at)
        VALUES ($1,$2,$3::timestamptz,$4,$5,'outbound','campaign','webchat','text',
          'PRIVATE-TOTALS-TEXT',$6,'sent',$3::timestamptz)`,
        [message, tenant, SENT, conversation, account, uuidv7()],
      );
      if (i >= bookings) continue;
      await c.query(
        `INSERT INTO booking_links(id,tenant_id,customer_id,branch_id,conversation_id,
        purpose,token_digest,expires_at,created_by,campaign_id,created_at)
        VALUES ($1,$2,$3,$4,$5,'booking',sha256(convert_to(random()::text,'UTF8')),
          '${onDay(5)}T10:00:00Z',$6,$7,$8::timestamptz - interval '1 second')`,
        [link, tenant, customer, branch, conversation, actor, campaignId, SENT],
      );
      await c.query(
        `INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,
        performer_user_id,starts_at,ends_at,blocked_until,status,source,booking_link_id,
        consent_text_version,consented_at,created_at)
        VALUES ($1,$2,$3,$4,$5,$6,now()+interval '1 day',now()+interval '1 day 1 hour',
          now()+interval '1 day 1 hour',$7,'booking_link',$8,'v1',now(),$9::timestamptz)`,
        [
          uuidv7(),
          tenant,
          customer,
          branch,
          service,
          actor,
          key === 'mb' && i === 0 ? 'completed' : 'cancelled',
          link,
          CREATED,
        ],
      );
    }
  });
}

beforeAll(async () => {
  w = await transitionWorld();
  await seed('ma', (await w.create('ma')).id, 1, 1);
  await seed(
    'mb',
    (
      await w.create('mb', {
        branchId: w.B,
        channelAccountId: w.accB,
        segmentId: w.segB,
      })
    ).id,
    3,
    2,
  );
  await seed('foreign', (await w.create('foreign')).id, 5, 4);
}, 60_000);
afterAll(async () => {
  await w?.close();
});

const get = (key: Key, query = RANGE) => w.call(key, 'GET', `/reports/campaigns?${query}`);
const report = async (key: Key, query = RANGE) => {
  const response = await get(key, query);
  expect(response.status, response.text).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.text).not.toMatch(
    /PRIVATE-TOTALS|\+84912345999|"(?:name|phone|text|customerId)"/,
  );
  return campaignTotalsReportSchema.parse(JSON.parse(response.text));
};

describe('GET /api/reports/campaigns (S7-11b)', () => {
  it.each([
    ['owner', 2, 4, 2, 3, 1],
    ['ma', 1, 1, 1, 1, 0],
    ['mb', 1, 3, 1, 2, 1],
    ['mc', 1, 1, 1, 1, 0],
  ] as const)(
    '%s counts only visible campaigns, excluding the foreign tenant',
    async (key, campaigns, sent, replied, bookings, bookingsCompleted) => {
      expect(await report(key)).toEqual({
        from: onDay(-6),
        to: V,
        timeZone: 'Asia/Ho_Chi_Minh',
        campaigns,
        sent,
        unknown: 0,
        replied,
        repliedRate: replied / sent,
        bookings,
        bookingsCompleted,
      });
    },
  );
  it('ANDs branch filters with campaign scope, including comma-separated and repeated ids', async () => {
    expect(await report('ma', `${RANGE}&branchIds=${w.B}`)).toMatchObject({
      campaigns: 0,
      ...EMPTY,
    });
    expect(await report('owner', `${RANGE}&branchIds=${w.A}`)).toMatchObject({
      campaigns: 1,
      sent: 1,
    });
    for (const filter of [`${w.A},${w.B}`, `${w.A}&branchIds=${w.B}`, 'all'])
      expect(await report('owner', `${RANGE}&branchIds=${filter}`)).toMatchObject({
        campaigns: 2,
        sent: 4,
      });
  });
  it('uses Vietnam dates and defaults to seven days ending on database today', async () => {
    expect(await report('owner', `from=${V}&to=${V}`)).toMatchObject({
      bookings: 3,
      sent: 4,
    });
    expect(await report('owner', `from=${onDay(-1)}&to=${onDay(-1)}`)).toMatchObject({
      campaigns: 2,
      ...EMPTY,
    });
    const { today, start } = (
      await w.rows<{ today: string; start: string }>(sql`SELECT
      (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today,
      ((clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 6)::text AS start`)
    )[0]!;
    expect(await report('owner', '')).toMatchObject({ from: start, to: today });
  });
  it('counts unknown results apart from sent and keeps their replies out of the rate', async () => {
    // Branch A's only recipient has a reply; its message result becomes unknown, then sent again.
    const setResult = (status: 'unknown' | 'sent') =>
      w.exec(
        `UPDATE messages SET send_status = $1 WHERE (id, sent_at) IN (SELECT r.message_id,
           r.message_sent_at FROM campaign_recipients r JOIN campaigns c
             ON c.tenant_id = r.tenant_id AND c.id = r.campaign_id WHERE c.branch_id = $2)`,
        [status, w.A],
      );
    await setResult('unknown');
    expect(await report('ma')).toMatchObject({
      sent: 0,
      unknown: 1,
      replied: 0,
      repliedRate: null,
      bookings: 1,
    });
    expect(await report('mb')).toMatchObject({ sent: 3, unknown: 0 });
    expect(await report('owner')).toMatchObject({
      sent: 3,
      unknown: 1,
      replied: 1,
      repliedRate: 1 / 3,
    });
    expect(await report('owner', `from=${onDay(-1)}&to=${onDay(-1)}`)).toMatchObject(EMPTY);
    await setResult('sent');
    expect(await report('owner')).toMatchObject({ sent: 4, unknown: 0, replied: 2 });
  });
  it.each([
    ['branchIds=broken', 'INVALID_BRANCH_FILTER'],
    ['branchIds=', 'INVALID_BRANCH_FILTER'],
    ['branchIds[]=all', 'INVALID_BRANCH_FILTER'],
    ['x=1', 'BAD_REQUEST'],
    ['from=2026-12-01&to=2026-11-30', 'BAD_REQUEST'],
    ['from=2026-01-01&to=2026-04-03', 'BAD_REQUEST'],
  ])('rejects %s', async (query, code) => {
    expect(codeOf(await get('owner', query))).toBe(`400 ${code}`);
  });
  it('requires campaign permissions and the campaign plan', async () => {
    for (const key of ['sa', 'rv'] as const)
      expect(codeOf(await get(key))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await get('noPlan'))).toBe('403 CAMPAIGN_DISABLED');
  });
  it('rechecks a revoked campaign.create on the next call with the same token', async () => {
    await w.exec('DELETE FROM user_branch_roles WHERE user_id = $1', [w.actors.ma.userId]);
    await w.exec(
      `INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
      SELECT $1,$2,$3,role_id,$4 FROM user_branch_roles WHERE user_id = $5`,
      [uuidv7(), w.tenant, w.actors.ma.userId, w.A, w.actors.mc.userId],
    );
    expect((await get('ma')).status).toBe(200);
    await w.exec(
      `DELETE FROM role_permissions WHERE permission_key = 'campaign.create'
      AND role_id IN (SELECT role_id FROM user_branch_roles WHERE user_id = $1)`,
      [w.actors.ma.userId],
    );
    expect(codeOf(await get('ma'))).toBe('403 PERMISSION_DENIED');
  });
});
