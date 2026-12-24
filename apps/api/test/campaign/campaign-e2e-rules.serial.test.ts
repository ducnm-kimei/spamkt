// S6-15c: real dispatch/feed, outbox relay, BullMQ send queue and Redis fake gateway.
// Serial because relayBatch claims pending outbox events belonging to every tenant.
import { SEND_PRIORITY, sendQueueName } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import '../support/low-campaign-quota.js';
import {
  at,
  buildCampaignE2eWorld,
  startHarness,
  stopHarness,
  type CampaignE2eHarness,
  type CampaignE2eWorld,
  type RecipientRow,
} from '../support/campaign-e2e-world.js';

// Handwritten business expectations, before the fixture: 90 skips + 25 sent + 185 pending.
const EXPECTED_300 = [
  { status: 'skipped', reason: 'no_thread', n: 15 },
  { status: 'skipped', reason: 'opted_out', n: 15 },
  { status: 'skipped', reason: 'open_conversation', n: 15 },
  { status: 'skipped', reason: 'recent_contact', n: 15 },
  { status: 'skipped', reason: 'frequency_cap', n: 15 },
  { status: 'skipped', reason: 'merged', n: 15 },
  { status: 'sent', reason: null, n: 25 },
  { status: 'pending', reason: null, n: 185 },
];
const HOURS = [
  '10:00',
  '11:00',
  '12:00',
  '13:00',
  '14:00',
  '15:00',
  '16:00',
  '17:00',
  '18:00',
  '19:00',
];
const EXPECTED_SENT_BY_HOUR = [3, 6, 9, 12, 15, 18, 21, 24, 25, 25];
const LONG = 30_000;
let w: CampaignE2eWorld;
let h: CampaignE2eHarness | undefined;

beforeEach(async () => {
  w = await buildCampaignE2eWorld();
}, LONG);
afterEach(async () => {
  try {
    if (h) await stopHarness(h);
  } finally {
    h = undefined;
    await w?.close();
  }
}, LONG);

function totals(rows: RecipientRow[]) {
  return rows.reduce<Record<string, number>>((counts, row) => {
    const key = `${row.status}/${row.reason ?? '-'}`;
    counts[key] = (counts[key] ?? 0) + 1;
    return counts;
  }, {});
}

it(
  '300 recipients: every skip reason together, 3/hour, 25/day and no orphaned queued message',
  async () => {
    // Put the skip cohorts before the eligible cohort so a quota deferral does not starve them.
    const noThread = await w.addCustomers('noThread', 15);
    const optedOut = await w.addCustomers('optedOut', 15);
    const open = await w.addCustomers('open', 15);
    const recent = await w.addCustomers('recent', 15);
    const capped = await w.addCustomers('capped', 15);
    const merged = await w.addCustomers('merged', 15);
    const eligible = await w.addCustomers('eligible', 210);
    const campaign = await w.approvedCampaign('300 recipients');
    await w.snapshot(campaign.id);
    expect(await w.recipients(campaign.id)).toHaveLength(300);
    await w.mergeAfterSnapshot(merged, eligible[0]!);
    h = await startHarness(w);

    for (const [i, hour] of HOURS.entries()) {
      await h.advanceTo(at(hour));
      const rows = await h.pump(campaign.id);
      expect(
        rows.filter((r) => r.status === 'sent'),
        hour,
      ).toHaveLength(EXPECTED_SENT_BY_HOUR[i]!);
      expect(
        rows.filter((r) => r.status === 'queued' && r.messageId === null),
        hour,
      ).toEqual([]);
    }

    const rows = await w.recipients(campaign.id);
    expect(totals(rows)).toEqual(
      Object.fromEntries(
        EXPECTED_300.map(({ status, reason, n }) => [`${status}/${reason ?? '-'}`, n]),
      ),
    );
    expect(rows).toHaveLength(300);
    expect(rows.some((r) => r.status === 'failed')).toBe(false);
    for (const [cohort, reason] of [
      [noThread, 'no_thread'],
      [optedOut, 'opted_out'],
      [open, 'open_conversation'],
      [recent, 'recent_contact'],
      [capped, 'frequency_cap'],
      [merged, 'merged'],
    ] as const) {
      for (const customer of cohort)
        expect(rows.find((r) => r.customer === customer.id)).toMatchObject({
          status: 'skipped',
          reason,
          messageId: null,
        });
    }
    const messages = await w.campaignMessages(campaign.id);
    expect(messages).toHaveLength(25);
    expect(messages.every((m) => m.status === 'sent')).toBe(true);
    expect(new Set(messages.map((m) => m.customer)).size).toBe(25);
    const allCampaignMessages = await w.rows<{
      id: string;
      customer: string;
      status: string;
    }>(sql`SELECT m.id::text AS id,
    c.customer_id::text AS customer, m.send_status AS status FROM messages m
    JOIN conversations c ON c.tenant_id = m.tenant_id AND c.id = m.conversation_id
    WHERE m.origin = 'campaign'`);
    expect(allCampaignMessages.map((m) => m.id).sort()).toEqual(messages.map((m) => m.id).sort());
    expect(new Set(allCampaignMessages.map((m) => m.customer)).size).toBe(25);
    const skipped = new Set(rows.filter((r) => r.status === 'skipped').map((r) => r.customer));
    expect(messages.filter((m) => skipped.has(m.customer))).toEqual([]);
    const commands = h.commands.filter((r) => r.command.origin === 'campaign');
    expect(commands).toHaveLength(25);
    expect(h.commands).toHaveLength(25);
    expect(new Set(commands.map((r) => r.command.externalMessageId)).size).toBe(25);
    expect(commands.map((r) => r.command.externalMessageId).sort()).toEqual(
      messages.map((m) => m.ext).sort(),
    );
    expect(
      commands.every(
        (r) => r.command.channelAccountId === w.account && r.command.priority === 'campaign',
      ),
    ).toBe(true);
    expect(h.jobs).toHaveLength(25);
    expect(
      h.jobs.every(
        (j) =>
          j.queue === sendQueueName(w.account) &&
          j.priority === SEND_PRIORITY.campaign &&
          j.type === 'campaign.send',
      ),
    ).toBe(true);
    expect(new Set(h.jobs.map((j) => j.recipientId))).toEqual(
      new Set(rows.filter((r) => r.status === 'sent').map((r) => r.id)),
    );
    expect(h.otherCommands).toEqual([]);
    expect(h.maxWaiting).toBeLessThanOrEqual(20);
  },
  LONG,
);

it(
  'staff first: at 10:00 VN a later manual chat reaches the gateway before waiting campaign sends',
  async () => {
    const customers = await w.addCustomers('eligible', 30);
    const campaign = await w.approvedCampaign('staff first');
    h = await startHarness(w);
    await w.dispatch(campaign.id);
    const queued = (await w.recipients(campaign.id)).filter((r) => r.status === 'queued');
    expect(queued.length).toBeGreaterThan(0);
    expect(queued.length).toBeLessThanOrEqual(20);
    await h.relay();
    const waiting = await h.waitingJobs();
    expect(waiting).toHaveLength(queued.length);
    expect(
      waiting.every((j) => j.type === 'campaign.send' && j.priority === SEND_PRIORITY.campaign),
    ).toBe(true);
    expect(h.commands).toEqual([]);

    // A pending customer's thread keeps the manual send independent of a queued campaign recipient.
    const pending = (await w.recipients(campaign.id)).find((r) => r.status === 'pending')!;
    const customer = customers.find((c) => c.id === pending.customer)!;
    expect(w.now()).toBe(at('10:00'));
    const manual = await w.manualMessage(customer);
    await h.drain();
    // Campaign jobs were relayed before the manual message existed, and drain relays it before
    // resuming the paused queue. Equal campaign priority would run the older campaign jobs first
    // (BullMQ FIFO within a priority), making this gateway-order assertion fail.
    expect(h.commands[0]!.command).toMatchObject({
      externalMessageId: manual.ext,
      origin: 'staff',
      priority: 'manual',
      channelAccountId: w.account,
    });
    const [stored] = await w.rows<{ status: string }>(
      sql`SELECT send_status AS status FROM messages WHERE id = ${manual.id}::uuid`,
    );
    expect(stored).toEqual({ status: 'sent' });
    expect(h.jobs[0]).toMatchObject({
      queue: sendQueueName(w.account),
      priority: SEND_PRIORITY.manual,
      type: 'message.send',
    });
    // Q-49 (b): 3 campaign sends/hour; the manual send uses no campaign quota.
    // All three waiting campaign sends must still reach the gateway in this same hour.
    expect(h.commands).toHaveLength(4);
    const campaignCommands = h.commands.slice(1);
    expect(campaignCommands).toHaveLength(3);
    expect(
      campaignCommands.every(
        ({ command }) =>
          command.origin === 'campaign' &&
          command.priority === 'campaign' &&
          command.channelAccountId === w.account,
      ),
    ).toBe(true);
    const messages = await w.campaignMessages(campaign.id);
    expect(messages).toHaveLength(3);
    expect(messages.every((m) => m.status === 'sent')).toBe(true);
    expect(campaignCommands.map((r) => r.command.externalMessageId).sort()).toEqual(
      messages.map((m) => m.ext).sort(),
    );
    const recipients = await w.recipients(campaign.id);
    expect(totals(recipients)).toEqual({ 'sent/-': 3, 'pending/-': 27 });
    expect(
      recipients
        .filter((r) => r.status === 'sent')
        .map((r) => r.id)
        .sort(),
    ).toEqual(queued.map((r) => r.id).sort());
    expect(w.now()).toBe(at('10:00'));
    expect(h.otherCommands).toEqual([]);
  },
  LONG,
);

it(
  'staff at 21:00 VN: a manual chat is sent while every waiting campaign send stays unsent',
  async () => {
    const customers = await w.addCustomers('eligible', 30);
    const campaign = await w.approvedCampaign('staff at 21:00');
    h = await startHarness(w);
    await w.dispatch(campaign.id);
    const queued = (await w.recipients(campaign.id)).filter((r) => r.status === 'queued');
    expect(queued.length).toBeGreaterThan(0);
    expect(queued.length).toBeLessThanOrEqual(20);
    await h.relay();
    const waiting = await h.waitingJobs();
    expect(waiting).toHaveLength(queued.length);
    expect(
      waiting.every((j) => j.type === 'campaign.send' && j.priority === SEND_PRIORITY.campaign),
    ).toBe(true);
    expect(h.commands).toEqual([]);

    const pending = (await w.recipients(campaign.id)).find((r) => r.status === 'pending')!;
    const customer = customers.find((c) => c.id === pending.customer)!;
    await h.advanceTo(at('21:00'));
    expect(w.now()).toBe(at('21:00'));
    const manual = await w.manualMessage(customer);
    await h.drain();
    expect(h.commands[0]!.command).toMatchObject({
      externalMessageId: manual.ext,
      origin: 'staff',
      priority: 'manual',
      channelAccountId: w.account,
    });
    const [stored] = await w.rows<{ status: string }>(
      sql`SELECT send_status AS status FROM messages WHERE id = ${manual.id}::uuid`,
    );
    expect(stored).toEqual({ status: 'sent' });
    expect(h.jobs[0]).toMatchObject({
      queue: sendQueueName(w.account),
      priority: SEND_PRIORITY.manual,
      type: 'message.send',
    });
    expect(h.commands).toHaveLength(1);
    expect((await w.recipients(campaign.id)).filter((r) => r.status === 'sent')).toEqual([]);
    expect(await w.campaignMessages(campaign.id)).toEqual([]);
    expect(h.otherCommands).toEqual([]);
  },
  LONG,
);

it.each([
  { cap: 2, ySent: 20, ySkipped: 0, totalSent: 40 },
  { cap: 1, ySent: 0, ySkipped: 20, totalSent: 20 },
])(
  'weekly cap across two campaigns: maxPerCustomer7d=$cap, account identities stay separate',
  async ({ cap, ySent, ySkipped, totalSent }) => {
    const eligible = await w.addCustomers('eligible', 20);
    // Reuse five Zalo UIDs on Q3, without creating any Q1 thread for these other profiles (Q-07).
    const other = await w.addCustomers('otherAccount', 5);
    if (cap === 1) await w.setWeeklyCap(1);
    h = await startHarness(w);
    const x = await w.approvedCampaign('X');
    for (const hour of HOURS) {
      await h.advanceTo(at(hour));
      await h.pump(x.id);
    }
    expect(totals(await w.recipients(x.id))).toEqual({ 'sent/-': 20, 'skipped/no_thread': 5 });
    expect(await w.campaignMessages(x.id)).toHaveLength(20);

    const y = await w.approvedCampaign('Y');
    for (const hour of HOURS) {
      await h.advanceTo(at(hour, 1));
      await h.pump(y.id);
    }
    const yRows = await w.recipients(y.id);
    expect(yRows.filter((r) => r.status === 'sent')).toHaveLength(ySent);
    expect(
      yRows.filter((r) => r.status === 'skipped' && r.reason === 'frequency_cap'),
    ).toHaveLength(ySkipped);
    expect(await w.campaignMessages(y.id)).toHaveLength(ySent);
    const beforeZ = h.commands.length;
    const z = await w.approvedCampaign('Z');
    await h.pump(z.id);
    expect(totals(await w.recipients(z.id))).toEqual({
      'skipped/frequency_cap': 20,
      'skipped/no_thread': 5,
    });
    expect(await w.campaignMessages(z.id)).toEqual([]);
    expect(h.commands).toHaveLength(beforeZ);
    expect(h.commands).toHaveLength(totalSent);

    for (const campaign of [x, y, z]) {
      const rows = await w.recipients(campaign.id);
      for (const customer of other)
        expect(rows.find((r) => r.customer === customer.id)).toMatchObject({
          status: 'skipped',
          reason: 'no_thread',
          messageId: null,
        });
    }
    const allMessages = [...(await w.campaignMessages(x.id)), ...(await w.campaignMessages(y.id))];
    for (const customer of eligible)
      expect(allMessages.filter((m) => m.customer === customer.id)).toHaveLength(cap);
    expect(allMessages.every((m) => m.status === 'sent')).toBe(true);
    expect(new Set(h.commands.map((r) => r.command.externalMessageId)).size).toBe(totalSent);
    expect(h.otherCommands).toEqual([]);
  },
  LONG,
);

it(
  'stop mid-run: durable inbound dừng skips an unsent recipient and preserves an already sent recipient',
  async () => {
    const customers = await w.addCustomers('eligible', 30);
    const campaign = await w.approvedCampaign('stop mid-run');
    h = await startHarness(w);
    for (const hour of ['10:00', '11:00', '12:00']) {
      await h.advanceTo(at(hour));
      await h.pump(campaign.id);
    }
    expect(h.commands).toHaveLength(9);
    await h.advanceTo(at('13:00'));
    await w.dispatch(campaign.id);
    await h.drain(1);
    expect(h.commands).toHaveLength(10);
    const midway = await w.recipients(campaign.id);
    expect(midway.filter((r) => r.status === 'sent')).toHaveLength(10);
    const unsent = midway.find((r) => r.status === 'queued' && r.messageId === null)!;
    const sent = midway.find((r) => r.status === 'sent')!;
    expect(unsent).toBeDefined();
    const k = customers.find((c) => c.id === unsent.customer)!;
    const received = customers.find((c) => c.id === sent.customer)!;
    const stopK = await h.receiveStop(k);
    const stopSent = await h.receiveStop(received);
    expect(await w.recipients(campaign.id)).toContainEqual(sent);
    // Consume the two waiting jobs at the same hour: one must recheck the new opt-out.
    await h.drain();
    for (const hour of ['14:00', '15:00', '16:00', '17:00', '18:00', '19:00']) {
      await h.advanceTo(at(hour));
      await h.pump(campaign.id);
    }
    const rows = await w.recipients(campaign.id);
    expect(rows.find((r) => r.customer === k.id)).toMatchObject({
      status: 'skipped',
      reason: 'opted_out',
      messageId: null,
    });
    expect(rows.find((r) => r.customer === received.id)).toEqual(sent);
    expect(totals(rows)).toEqual({ 'sent/-': 25, 'skipped/opted_out': 1, 'pending/-': 4 });
    const messages = await w.campaignMessages(campaign.id);
    expect(messages).toHaveLength(25);
    expect(messages.filter((m) => m.customer === k.id)).toEqual([]);
    expect(h.commands.some((r) => r.command.threadId === k.threadId)).toBe(false);
    expect(h.commands).toHaveLength(25);
    expect(h.otherCommands).toEqual([]);
    const optOuts = await w.rows<{ customer: string; status: string; source: string }>(
      sql`SELECT customer_id::text AS customer, status, source FROM opt_outs`,
    );
    expect(optOuts).toEqual(
      expect.arrayContaining([
        { customer: k.id, status: 'opted_out', source: 'customer_keyword' },
        { customer: received.id, status: 'opted_out', source: 'customer_keyword' },
      ]),
    );
    expect(optOuts).toHaveLength(2);
    const inbound = await w.rows<{
      id: string;
      text: string;
      origin: string;
      conversation: string;
    }>(
      sql`SELECT id::text AS id, text, origin, conversation_id::text AS conversation FROM messages WHERE id IN (${stopK.id}::uuid, ${stopSent.id}::uuid)`,
    );
    expect(inbound).toEqual(
      expect.arrayContaining([
        { id: stopK.id, text: 'dừng', origin: 'customer', conversation: k.conversation },
        { id: stopSent.id, text: 'dừng', origin: 'customer', conversation: received.conversation },
      ]),
    );
    expect(inbound).toHaveLength(2);
    const events = await w.rows<{ message: string; reason: string }>(
      sql`SELECT source_message_id::text AS message, reason_code AS reason FROM opt_out_events`,
    );
    expect(events).toEqual(
      expect.arrayContaining([
        { message: stopK.id, reason: 'keyword' },
        { message: stopSent.id, reason: 'keyword' },
      ]),
    );
    expect(events).toHaveLength(2);
  },
  LONG,
);
