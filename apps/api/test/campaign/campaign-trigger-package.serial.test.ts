// S31-06: the package_expiring event trigger, from the package marker to the existing recipient,
// feed and per-account send queue. FakeChannel is the only outbound boundary. Markers are set by the
// owner role on the harness clock (two local days ahead of the real one).
import { utcMsToLocal, type CampaignTriggerType } from '@spamkt/shared';
import '../support/no-stranger-gap.js';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  enrollPackageExpiring,
  packageCandidates,
} from '../../src/modules/campaign/campaign-enroll.repository.js';
import { createPackageExpiringSubscription } from '../../src/modules/campaign/campaign-trigger.consumer.js';
import { applyOptOutChange } from '../../src/modules/customer/opt-out-write.repository.js';
import { withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import {
  at,
  buildCampaignE2eWorld,
  startHarness,
  stopHarness,
  type CampaignE2eHarness,
  type CampaignE2eWorld,
} from '../support/campaign-e2e-world.js';
import {
  createContinuous,
  registerHarness,
  runSlot,
  texts,
} from '../support/campaign-e2e-continuous.js';
import { codeOf } from '../support/session-http.js';

const LONG = 60_000;
const DAY = 86_400_000;
const HOUR = 3_600_000;
const TRIGGER: CampaignTriggerType = 'package_expiring';
/** The harness clock of a scan, and the marker recorded one hour before it. */
const NOW = () => at('10:00');
const MARKED = () => at('09:00');

let w: CampaignE2eWorld;
const worlds: CampaignE2eWorld[] = [];
const harnesses: CampaignE2eHarness[] = [];

beforeEach(async () => {
  w = await buildCampaignE2eWorld();
  worlds.push(w);
}, LONG);

afterEach(async () => {
  for (const current of harnesses.splice(0).reverse()) await stopHarness(current);
  for (const world of worlds.splice(0).reverse()) await world.close();
}, LONG);

async function harness() {
  const current = await startHarness(w);
  registerHarness(w, current);
  harnesses.push(current);
  return current;
}

const reminder = (world = w, daysBefore: 7 | 1 = 7) =>
  createContinuous(world, {
    kind: 'event',
    trigger: { type: 'package_expiring', daysBefore },
    steps: [{ delayDays: 0, template: 'Chào {ten_khach}, gói của bạn sắp hết hạn.' }],
  });

const lastDay = (now: number, days: number) => utcMsToLocal(now + days * DAY).date;

async function addPackage(
  customerId: string,
  options: {
    world?: CampaignE2eWorld;
    branchId?: string | null;
    expiresOn?: string;
    seven?: number | null;
    one?: number | null;
  } = {},
) {
  const world = options.world ?? w;
  const id = uuidv7();
  const seven = options.seven === undefined ? MARKED() : options.seven;
  await asOwnerTenant(world.tenant, (client) =>
    client.query(
      `INSERT INTO customer_packages
         (id, tenant_id, customer_id, title, branch_id, expires_on, created_by, kind,
          expiring_7_at, expiring_1_at)
       VALUES ($1, $2, $3, 'Package', $4, $5, $6, 'sessions', $7, $8)`,
      [
        id,
        world.tenant,
        customerId,
        options.branchId === undefined ? world.branchQ1 : options.branchId,
        options.expiresOn ?? lastDay(NOW(), 7),
        world.owner.userId,
        seven === null ? null : new Date(seven).toISOString(),
        options.one == null ? null : new Date(options.one).toISOString(),
      ],
    ),
  );
  return id;
}

const emit = (packageId: string, customerId: string, now = NOW, tenantId = w.tenant) =>
  createPackageExpiringSubscription(now).handle({
    tenantId,
    eventId: uuidv7(),
    data: { packageId, customerId, daysBefore: 7, expiresOn: lastDay(NOW(), 7) },
  });

const enroll = (campaignId: string, packageId: string, now = NOW()) =>
  withTenant(w.tenant, (tx) => enrollPackageExpiring(tx, campaignId, packageId, now));

const candidates = (campaignId: string, now = NOW()) =>
  withTenant(w.tenant, async (tx) =>
    (await packageCandidates(tx, campaignId, now)).map(({ id }) => id),
  );

const enrollments = (campaignId: string, world = w) =>
  world.rows<{
    customer: string;
    key: string;
    type: string;
    status: string;
    reason: string | null;
  }>(sql`SELECT customer_id::text AS customer, source_key AS key, trigger_type AS type, status,
      stop_reason AS reason FROM campaign_enrollments WHERE campaign_id = ${campaignId}::uuid
    ORDER BY source_key`);

const recipients = (campaignId: string) =>
  w.rows<{ status: string; reason: string | null }>(sql`
    SELECT status, reason_code AS reason FROM campaign_recipients
    WHERE campaign_id = ${campaignId}::uuid ORDER BY id`);

const optOut = (customerId: string) =>
  withTenant(w.tenant, (tx) =>
    applyOptOutChange(tx, new AuditWriter(), customerId, {
      action: 'opted_out',
      source: 'staff',
      reasonCode: 'customer_request',
      actorUserId: w.owner.userId,
    }),
  );

const eligible = async (count = 1) => w.addCustomers('eligible', count);

describe('package_expiring enrollment and sending', () => {
  it(
    'sends one message for a repeated event followed by the tick',
    async () => {
      const [customer] = await eligible();
      const campaign = await reminder();
      const packageId = await addPackage(customer!.id);
      await emit(packageId, customer!.id);
      await emit(packageId, customer!.id);
      const h = await harness();
      await runSlot(w, campaign.id, NOW());
      expect(await enrollments(campaign.id)).toEqual([
        {
          customer: customer!.id,
          key: `package:${packageId}:7`,
          type: TRIGGER,
          status: expect.any(String),
          reason: null,
        },
      ]);
      expect(await recipients(campaign.id)).toHaveLength(1);
      expect(texts(h)).toHaveLength(1);
    },
    LONG,
  );

  it(
    'recovers a lost event from the tick alone',
    async () => {
      const [customer] = await eligible();
      const campaign = await reminder();
      await addPackage(customer!.id);
      const h = await harness();
      await runSlot(w, campaign.id, NOW());
      expect(await enrollments(campaign.id)).toHaveLength(1);
      expect(texts(h)).toHaveLength(1);
    },
    LONG,
  );

  it(
    'ignores a package with only the other mark, of another branch, or not due any more',
    async () => {
      const [customer] = await eligible();
      const campaign = await reminder();
      const otherMark = await addPackage(customer!.id, { seven: null, one: MARKED() });
      const otherBranch = await addPackage(customer!.id, { branchId: w.branchQ3 });
      const renewed = await addPackage(customer!.id, { expiresOn: lastDay(NOW(), 30) });
      for (const packageId of [otherMark, otherBranch, renewed])
        expect(await enroll(campaign.id, packageId)).toBe('gone');
      // The scan does not filter on the last day; enrollment does.
      expect(await candidates(campaign.id)).toEqual([renewed]);
      expect(await enrollments(campaign.id)).toEqual([]);
    },
    LONG,
  );

  it(
    'reaches a package without a branch only through a conversation on the campaign account',
    async () => {
      const [talking] = await eligible();
      const [silent] = await w.addCustomers('noThread', 1);
      const [elsewhere] = await w.addCustomers('otherAccount', 1);
      const campaign = await reminder();
      const reached = await addPackage(talking!.id, { branchId: null });
      const none = await addPackage(silent!.id, { branchId: null });
      const otherAccount = await addPackage(elsewhere!.id, { branchId: null });
      expect(await candidates(campaign.id)).toEqual([reached]);
      expect(await enroll(campaign.id, none)).toBe('gone');
      expect(await enroll(campaign.id, otherAccount)).toBe('gone');
      expect(await enroll(campaign.id, reached)).toBe('enrolled');
      expect(await candidates(campaign.id)).toEqual([]);
    },
    LONG,
  );

  it(
    'does not enroll a mark recorded before the campaign ran',
    async () => {
      const [customer] = await eligible();
      const campaign = await reminder();
      const before = Date.now() - HOUR;
      const packageId = await addPackage(customer!.id, {
        seven: before,
        expiresOn: lastDay(Date.now(), 7),
      });
      expect(await enroll(campaign.id, packageId, Date.now())).toBe('not_running');
      expect(await enrollments(campaign.id)).toEqual([]);
    },
    LONG,
  );

  it(
    'enrolls the surviving profile of a merged customer once',
    async () => {
      const [kept] = await eligible();
      const [merged] = await w.addCustomers('noThread', 1);
      await w.mergeAfterSnapshot([merged!], kept!);
      const campaign = await reminder();
      const packageId = await addPackage(merged!.id, { branchId: null });
      await emit(packageId, merged!.id);
      const h = await harness();
      await runSlot(w, campaign.id, NOW());
      expect(await enrollments(campaign.id)).toEqual([
        expect.objectContaining({ customer: kept!.id }),
      ]);
      expect(texts(h)).toHaveLength(1);
    },
    LONG,
  );

  it(
    'leaves the packages and campaigns of another tenant untouched',
    async () => {
      const foreign = await buildCampaignE2eWorld();
      worlds.push(foreign);
      const [theirs] = await foreign.addCustomers('eligible', 1);
      const foreignCampaign = await reminder(foreign);
      const foreignPackage = await addPackage(theirs!.id, { world: foreign });
      const [mine] = await eligible();
      const campaign = await reminder();
      const packageId = await addPackage(mine!.id);
      await emit(foreignPackage, theirs!.id);
      expect(await enroll(campaign.id, foreignPackage)).toBe('gone');
      expect(await candidates(campaign.id)).toEqual([packageId]);
      await emit(packageId, mine!.id);
      expect(await enrollments(campaign.id)).toEqual([
        expect.objectContaining({ customer: mine!.id }),
      ]);
      expect(await enrollments(foreignCampaign.id, foreign)).toEqual([]);
    },
    LONG,
  );

  it(
    'sends nothing to a customer who opted out before the feed',
    async () => {
      const [customer] = await eligible();
      const campaign = await reminder();
      await emit(await addPackage(customer!.id), customer!.id);
      await optOut(customer!.id);
      const h = await harness();
      await runSlot(w, campaign.id, NOW());
      expect(await recipients(campaign.id)).toEqual([{ status: 'skipped', reason: 'opted_out' }]);
      expect(texts(h)).toEqual([]);
    },
    LONG,
  );

  it(
    'sends nothing to a customer who opted out after the message was queued',
    async () => {
      const [customer] = await eligible();
      const campaign = await reminder();
      await emit(await addPackage(customer!.id), customer!.id);
      const h = await harness();
      await w.dispatch(campaign.id);
      await h.relay();
      expect((await h.waitingJobs()).length).toBeGreaterThan(0);
      await optOut(customer!.id);
      await h.drain();
      expect(await recipients(campaign.id)).toEqual([{ status: 'skipped', reason: 'opted_out' }]);
      expect(texts(h)).toEqual([]);
    },
    LONG,
  );

  const changes: [string, () => [string, unknown[]]][] = [
    ['cancelled', () => [`status = 'cancelled', cancel_reason = 'Test'`, []]],
    ['completed', () => [`status = 'completed'`, []]],
    ['renewed', () => [`expires_on = $2`, [lastDay(NOW(), 90)]]],
    // The DB lets a package expire only once its last day is past on the real clock.
    ['expired', () => [`status = 'expired', expires_on = $2`, [lastDay(Date.now(), -1)]]],
  ];
  const change = async (packageId: string, make: () => [string, unknown[]]) => {
    const [assignment, values] = make();
    await asOwnerTenant(w.tenant, (client) =>
      client.query(`UPDATE customer_packages SET ${assignment} WHERE id = $1`, [
        packageId,
        ...values,
      ]),
    );
  };

  const remindAt = (campaignId: string, daysBefore: 7 | 1) =>
    asOwnerTenant(w.tenant, (client) =>
      client.query(`UPDATE campaigns SET trigger = $2 WHERE id = $1`, [
        campaignId,
        JSON.stringify({ type: TRIGGER, daysBefore }),
      ]),
    );

  it.each(['feed', 'send'])(
    'stops an old mark after the campaign is re-approved with another, before the %s',
    async (stage) => {
      const [customer] = await eligible();
      const campaign = await reminder();
      const packageId = await addPackage(customer!.id);
      await emit(packageId, customer!.id);
      const h = await harness();
      if (stage === 'send') {
        await w.dispatch(campaign.id);
        await h.relay();
        expect((await h.waitingJobs()).length).toBeGreaterThan(0);
        await remindAt(campaign.id, 1);
        await h.drain();
      } else {
        await remindAt(campaign.id, 1);
        await runSlot(w, campaign.id, NOW());
      }
      expect(await recipients(campaign.id)).toEqual([
        { status: 'skipped', reason: 'package_changed' },
      ]);
      expect(await enrollments(campaign.id)).toEqual([
        expect.objectContaining({ status: 'stopped', reason: 'package_changed' }),
      ]);
      expect(texts(h)).toEqual([]);
    },
    LONG,
  );

  const outcomes = (campaignId: string) =>
    w.rows<{ key: string; status: string; reason: string | null }>(sql`
      SELECT e.source_key AS key, r.status, r.reason_code AS reason
      FROM campaign_recipients r JOIN campaign_enrollments e ON e.id = r.enrollment_id
      WHERE r.campaign_id = ${campaignId}::uuid ORDER BY r.id`);

  it(
    'sends one reminder a day per customer, for the package expiring first',
    async () => {
      const [customer] = await eligible();
      const campaign = await reminder();
      const later = await addPackage(customer!.id);
      const nearer = await addPackage(customer!.id, { expiresOn: lastDay(NOW(), 3) });
      await emit(later, customer!.id);
      await emit(nearer, customer!.id);
      const h = await harness();
      await runSlot(w, campaign.id, NOW());
      // Marked after today's reminder went out: nothing more for this customer today.
      const third = await addPackage(customer!.id, { expiresOn: lastDay(NOW(), 2) });
      await emit(third, customer!.id);
      await runSlot(w, campaign.id, NOW());
      const found = await outcomes(campaign.id);
      expect(found).toHaveLength(3);
      expect(found).toEqual(
        expect.arrayContaining([
          { key: `package:${nearer}:7`, status: 'sent', reason: null },
          { key: `package:${later}:7`, status: 'skipped', reason: 'frequency_cap' },
          { key: `package:${third}:7`, status: 'skipped', reason: 'frequency_cap' },
        ]),
      );
      expect(texts(h)).toHaveLength(1);
    },
    LONG,
  );

  it.each(changes)(
    'stops with package_changed when the package is %s before the feed',
    async (_name, make) => {
      const [customer] = await eligible();
      const campaign = await reminder();
      const packageId = await addPackage(customer!.id);
      await emit(packageId, customer!.id);
      await change(packageId, make);
      const h = await harness();
      await runSlot(w, campaign.id, NOW());
      expect(await recipients(campaign.id)).toEqual([
        { status: 'skipped', reason: 'package_changed' },
      ]);
      expect(await enrollments(campaign.id)).toEqual([
        expect.objectContaining({ status: 'stopped', reason: 'package_changed' }),
      ]);
      expect(texts(h)).toEqual([]);
    },
    LONG,
  );

  it.each(changes)(
    'stops with package_changed when the package is %s before the send',
    async (_name, make) => {
      const [customer] = await eligible();
      const campaign = await reminder();
      const packageId = await addPackage(customer!.id);
      await emit(packageId, customer!.id);
      const h = await harness();
      await w.dispatch(campaign.id);
      await h.relay();
      expect((await h.waitingJobs()).length).toBeGreaterThan(0);
      await change(packageId, make);
      await h.drain();
      expect(await recipients(campaign.id)).toEqual([
        { status: 'skipped', reason: 'package_changed' },
      ]);
      expect(texts(h)).toEqual([]);
    },
    LONG,
  );

  it.each([
    ['another mark', 'event', { type: TRIGGER, daysBefore: 3 }, 1],
    ['a drip campaign', 'drip', { type: TRIGGER, daysBefore: 7 }, 2],
  ])(
    'refuses %s with TRIGGER_INVALID',
    async (_name, kind, trigger, steps) => {
      const reply = await w.call(w.creator, 'POST', '/campaigns', {
        name: `Package ${uuidv7()}`,
        branchId: w.branchQ1,
        channelAccountId: w.account,
        kind,
        trigger,
        segmentId: null,
        steps: Array.from({ length: steps }, (_, i) => ({ delayDays: i, template: 'Chào' })),
        endsAt: new Date(Date.now() + 30 * DAY).toISOString(),
      });
      expect(codeOf(reply), reply.text).toBe('422 TRIGGER_INVALID');
    },
    LONG,
  );
});
