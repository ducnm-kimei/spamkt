// S6-09c (CLAUDE.md invariants 1, 4, 6, 7; erd.md decisions 42, 43, 47): the campaign.send v1
// runner of the send queues. It reserves the not-yet-friend quota and the limiter, rechecks the
// rules in one transaction, creates the campaign message (attempt 0 claimed) and settles it through
// the message.send runner; a dropped recipient never has a messages row. The runner is called
// directly with a test job context (rules clock fixed at 10:00 VN two local days ahead) and a fake
// gateway on Redis; the priority case runs the real worker and relay. No Zalo: the fake gateway
// replies itself. A serial file: the relay claims the pending outbox rows of every tenant. Redis
// keys are test-owned (the fixture's accounts) and removed after each test; never KEYS or FLUSH.
import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import type { INestApplicationContext } from '@nestjs/common';
import { createLogger } from '@spamkt/logger';
import {
  QUEUE_PREFIX,
  sendQueueName,
  sendResultSchema,
  UNFRIENDED_LIMIT,
  ZALO_SEND_CLAIM_GATEWAY,
  zaloSendClaimKey,
  zaloSendCommandKey,
  zaloSendReplyKey,
  type ZaloSendRequest,
  zaloSendRequestSchema,
} from '@spamkt/shared';
import { eventually } from '@spamkt/shared/testing/eventually';
import { Queue } from 'bullmq';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import '../support/low-campaign-quota.js';
import { PNG_1X1 } from '../support/images.js';
import { mediaStorageFixture } from '../support/media-storage.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { accountOfTenant } from '../../src/modules/channel/channel-account.repository.js';
import { skipPendingRecipients } from '../../src/modules/campaign/campaign-transition.repository.js';
import {
  queueCampaignMessage,
  queueOutboundMessage,
  type SendAccess,
} from '../../src/modules/chat/send/outbound.repository.js';
import {
  CORE_SEND_LIMITS,
  releaseCampaignQuota,
  reserveCampaignQuota,
  reserveSend,
} from '../../src/modules/chat/send/send-rate.js';
import {
  SEND_RETRY_BASE_MS,
  CAMPAIGN_RETRY_WINDOW_MS,
} from '../../src/modules/chat/send/send-result.js';
import { createSendHandlers } from '../../src/modules/chat/send/send.processor.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import {
  type ApiConfig,
  loadApiConfig,
  redisOptions,
} from '../../src/platform/config/config.module.js';
import {
  closeOutboxRelay,
  openDatabase,
  openOutboxRelay,
  relayBatch,
  withTenant,
} from '../../src/platform/db/index.js';
import { relayJobId } from '../../src/platform/outbox/relay.js';
import { enqueue, type JobRunner, verifyAccount } from '../../src/platform/queue/index.js';
import {
  createWorker,
  SEND_QUEUES_KEY,
  startWorker,
} from '../../src/platform/queue/worker.module.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

const env = { ...process.env, NODE_ENV: 'test', APP_ROLE: 'worker', LOG_LEVEL: 'debug' };
const config: ApiConfig = loadApiConfig(env);
const redis = new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 });
redis.on('error', () => {
  /* Awaited commands report failures. */
});
const TIMING = { acceptMs: 300, resultMs: 900 };
const LONG = 60_000;
const MIN = 60_000;
const LOCAL_DAY = new Date(Date.now() + 7 * 3_600_000 + 2 * 86_400_000).toISOString().slice(0, 10);
const at = (hm: string) => Date.parse(`${LOCAL_DAY}T${hm}:00+07:00`);
const NOW = at('10:00');
const NIGHT = at('21:00');

// Every log line of the worker: never a template text, a customer name or a phone.
let raw = '';
const destination = new Writable({
  write(chunk: Buffer, _encoding, done) {
    raw += chunk.toString();
    done();
  },
});
const secrets: string[] = [];

let w: Awaited<ReturnType<typeof transitionWorld>>;
let app: INestApplicationContext | undefined;
const gateways: { stop(): Promise<void> }[] = [];
const keys = new Set<string>();

const rateKey = (account: string, set: string) => `spamkt:send-rate:${account}:${set}`;
const campaignKey = (account: string) => rateKey(account, 'all:campaign:stranger');
const limiterKeys = (account: string) => [
  rateKey(account, 'all'),
  rateKey(account, 'bulk'),
  rateKey(account, 'next'),
  campaignKey(account),
];
const ownKeys = (account: string, ext: string) => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    keys.add(zaloSendClaimKey(account, ext, attempt));
    keys.add(zaloSendReplyKey(account, ext, attempt));
  }
};

async function drain(): Promise<void> {
  for (;;) {
    const { claimed } = await relayBatch(100, async (events) => ({
      published: events.map((e) => e.id),
    }));
    if (claimed === 0) return;
  }
}
async function stopWorker(): Promise<void> {
  const current = app;
  app = undefined;
  if (!current) return;
  await current.close(); // closes both pools: reopened for the rest of the file
  openDatabase();
  openOutboxRelay();
}
async function startSendWorker() {
  await stopWorker();
  app = await createWorker(config, createLogger('debug', destination), {
    ingest: false,
    registrations: [],
    send: { limits: {}, timing: TIMING },
    relay: { idleMs: 50, backoffMs: [50, 200] },
    destination,
  });
  await startWorker(app);
}

beforeAll(async () => {
  w = await transitionWorld();
  openOutboxRelay();
  // Booking pages on for the main tenant (the link template cases need it).
  await w.exec(
    `UPDATE tenants SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{booking}',
       COALESCE(settings->'booking', '{}'::jsonb) || '{"publicEnabled": true}'::jsonb)
     WHERE id = $1`,
    [w.tenant],
  );
}, LONG);
beforeEach(async () => {
  await redis.del(...limiterKeys(w.accA));
});
afterEach(async () => {
  await stopWorker();
  for (const g of gateways.splice(0)) await g.stop();
  await redis.del(...limiterKeys(w.accA), zaloSendCommandKey(w.accA));
  if (keys.size) await redis.del(...keys);
  keys.clear();
  for (const secret of secrets) expect(raw).not.toContain(secret);
});
afterAll(async () => {
  await stopWorker();
  redis.disconnect();
  await closeOutboxRelay();
  await w?.close();
});

/** The fake gateway of account A: pops, claims `gateway` (NX) like the real one, replies sent (or
 * a non-retryable failure `fail`, a command that never left). */
function gateway(fail?: 'invalid_command' | 'blocked' | 'temporary') {
  const conn = new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: null });
  conn.on('error', () => undefined);
  const commands: ZaloSendRequest[] = [];
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      const popped = await conn.brpop(zaloSendCommandKey(w.accA), 1).catch(() => null);
      if (!popped) continue;
      const request = zaloSendRequestSchema.parse(JSON.parse(popped[1]));
      const { command, attempt } = request;
      const claim = zaloSendClaimKey(w.accA, command.externalMessageId, attempt);
      if ((await redis.set(claim, ZALO_SEND_CLAIM_GATEWAY, 'EX', 600, 'NX')) !== 'OK') continue;
      commands.push(request);
      const base = {
        tenantId: command.tenantId,
        channelAccountId: command.channelAccountId,
        externalMessageId: command.externalMessageId,
      };
      const sent = {
        status: 'sent',
        ...base,
        externalEventId: uuidv7(),
        cliMsgId: null,
        sentAt: new Date().toISOString(),
      };
      const failed = { status: 'failed', ...base, error: fail, retryable: fail === 'temporary' };
      const reply = sendResultSchema.parse(fail ? failed : sent);
      const box = zaloSendReplyKey(w.accA, command.externalMessageId, attempt);
      await redis.set(box, JSON.stringify(reply), 'EX', 600);
    }
  })();
  const handle = {
    commands,
    async stop() {
      stopped = true;
      await loop;
      conn.disconnect();
    },
  };
  gateways.push(handle);
  return handle;
}

class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}
class Limited extends Error {
  constructor(readonly ms: number) {
    super('TEST_RATE_LIMITED');
  }
}
/** Runs campaign.send v1 once; returns the delay or rate limit asked for, else null. `failFirst`:
 * the first transaction of the run throws (a DB error); `addedAt`: the job's age. `message`: the
 * id is a messages id and message.send v1 runs instead (priority campaign). `beforeTx(n)`: runs and
 * commits before the run's n-th transaction (0-based), e.g. a change racing the claim. */
async function run(
  recipientId: string,
  opts: {
    now?: number;
    tenantId?: string;
    addedAt?: number;
    failFirst?: boolean;
    message?: boolean;
    priority?: 'manual' | 'campaign';
    beforeTx?: (n: number) => Promise<void>;
    loadMedia?: () => Promise<Uint8Array>;
  } = {},
): Promise<{ delay: number } | { rateLimit: number } | null> {
  const handlers = createSendHandlers({
    connect: () => new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 }),
    timing: TIMING,
    campaignNow: () => opts.now ?? NOW,
    loadMedia:
      opts.loadMedia ?? ((tenantId, key) => mediaStorageFixture().storage.getObject(tenantId, key)),
  });
  const job = opts.message === true ? 'message.send' : 'campaign.send';
  const runner = handlers.handlers[job]?.[1] as JobRunner;
  const tenantId = opts.tenantId ?? w.tenant;
  let fail = opts.failFirst === true;
  let txs = 0;
  try {
    await runner.run(
      opts.message === true
        ? { messageId: recipientId, priority: opts.priority ?? 'campaign' }
        : { recipientId },
      {
        tenantId,
        jobId: uuidv7(),
        channelAccountId: w.accA,
        addedAt: opts.addedAt ?? Date.now(),
        inTenant: async (fn) => {
          await opts.beforeTx?.(txs++);
          if (!fail) return withTenant(tenantId, fn);
          fail = false;
          return Promise.reject(new Error('TEST_DB_DOWN'));
        },
        delay: async (ms) => {
          throw new Delayed(ms);
        },
        rateLimit: async (ms) => {
          throw new Limited(ms);
        },
      },
    );
  } catch (error) {
    if (error instanceof Delayed) return { delay: error.ms };
    if (error instanceof Limited) return { rateLimit: error.ms };
    throw error;
  } finally {
    await handlers.close();
  }
  return null;
}

type Target = {
  campaignId: string;
  customer: string;
  conversation: string;
  recipientId: string;
  ext: string;
};
/** A running branch-A campaign on account A with one queued recipient (a fresh customer with a
 * `done` user thread). `optedOutChild`: a merged child profile of that customer is opted out. */
async function target(
  opts: { template?: string; linkOrigin?: string | null; optedOutChild?: boolean } = {},
): Promise<Target> {
  const c = await w.create('ma');
  await w.force(c.id, 'running');
  const template = opts.template ?? `Uu dai ${uuidv7()} cho {ten_khach} tai {co_so}`;
  secrets.push(template.replace(/\{[a-z_]+\}/g, '').trim());
  await w.exec(`UPDATE campaigns SET template = $2, link_origin = $3 WHERE id = $1`, [
    c.id,
    template,
    opts.linkOrigin ?? null,
  ]);
  const customer = uuidv7();
  const conversation = uuidv7();
  const name = `Khach ${uuidv7()}`;
  secrets.push(name);
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name, customer_code)
      VALUES (${customer}, ${w.tenant}, 'manual', ${name}, 'KHLEAK01')`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at, last_message_id)
      VALUES (${conversation}, ${w.tenant}, ${w.A}, ${w.accA}, ${customer}, 'user',
        ${`thr-${uuidv7()}`}, 'done', now() - interval '3 days', now() - interval '3 days', ${uuidv7()})`);
    if (opts.optedOutChild) {
      const child = uuidv7();
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name,
          merged_into_id, merged_at)
        VALUES (${child}, ${w.tenant}, 'manual', 'Khach phu', ${customer}, now())`);
      await tx.execute(sql`INSERT INTO opt_outs (tenant_id, customer_id, status, source, changed_by,
          changed_at)
        VALUES (${w.tenant}, ${child}, 'opted_out', 'staff', ${w.actors.owner.userId}, now())`);
    }
  });
  const recipientId = uuidv7();
  await w.exec(
    `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
       conversation_id, status, queued_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'queued', now())`,
    [recipientId, w.tenant, c.id, w.accA, customer, conversation],
  );
  const ext = uuidv5(`${c.id}/${customer}`, uuidv5.URL).toLowerCase();
  ownKeys(w.accA, ext);
  return { campaignId: c.id, customer, conversation, recipientId, ext };
}

type RecipientRow = {
  status: string;
  reason: string | null;
  queuedAt: string | null;
  messageId: string | null;
};
const recipient = async (id: string, tenant = w.tenant): Promise<RecipientRow | undefined> =>
  withTenant(tenant, async (tx) => {
    const { rows } = await tx.execute<RecipientRow>(sql`SELECT status, reason_code AS reason,
        queued_at::text AS "queuedAt", message_id::text AS "messageId"
      FROM campaign_recipients WHERE id = ${id}::uuid`);
    return rows[0];
  });
const messagesOf = (conversation: string) =>
  w.rows<{
    id: string;
    origin: string;
    text: string;
    ext: string;
    status: string;
  }>(sql`SELECT id::text AS id, origin, text, external_message_id::text AS ext,
      send_status AS status
    FROM messages WHERE conversation_id = ${conversation}::uuid AND direction = 'outbound'`);
const inCampaignSet = async (ext: string) =>
  (await redis.zscore(campaignKey(w.accA), `${ext}:0`)) !== null;

it(
  'sends a valid queued recipient once: campaign origin and priority, uuidv5 key, message_id set',
  async () => {
    const gw = gateway();
    const t = await target();
    expect(await run(t.recipientId)).toBeNull();
    expect(gw.commands).toHaveLength(1);
    expect(gw.commands[0]!.command).toMatchObject({
      externalMessageId: t.ext,
      origin: 'campaign',
      priority: 'campaign',
    });
    expect(gw.commands[0]!.attempt).toBe(0);
    const [m] = await messagesOf(t.conversation);
    expect(m).toMatchObject({ origin: 'campaign', ext: t.ext, status: 'sent' });
    expect(m!.text).not.toContain('{ten_khach}');
    // S35-01d: the customer code is a staff label, never part of the greeting.
    expect(m!.text).not.toContain('KHLEAK01');
    const r = await recipient(t.recipientId);
    expect(r).toMatchObject({ status: 'sent', reason: null, messageId: m!.id });
    expect(await inCampaignSet(t.ext)).toBe(true);
  },
  LONG,
);

it(
  'a {link_dat_lich} template gets its own campaign link; the 3 live staff links stay',
  async () => {
    const gw = gateway();
    const origin = 'https://demo.spa.localhost';
    const t = await target({ template: 'Dat lich tai {link_dat_lich}', linkOrigin: origin });
    for (let i = 0; i < 3; i += 1)
      await w.exec(
        `INSERT INTO booking_links (id, tenant_id, customer_id, branch_id, conversation_id, purpose,
           token_digest, expires_at, created_by)
         VALUES ($1, $2, $3, $4, $5, 'booking', sha256(convert_to(random()::text, 'UTF8')),
           now() + interval '7 days', $6)`,
        [uuidv7(), w.tenant, t.customer, w.A, t.conversation, w.actors.owner.userId],
      );
    expect(await run(t.recipientId)).toBeNull();
    expect(gw.commands).toHaveLength(1);
    const links = await w.rows<{
      campaign: string | null;
      revoked: boolean;
      createdBy: string;
    }>(sql`SELECT campaign_id::text AS campaign, revoked_at IS NOT NULL AS revoked,
        created_by::text AS "createdBy"
      FROM booking_links WHERE customer_id = ${t.customer}::uuid`);
    const own = links.filter((l) => l.campaign === t.campaignId);
    expect(own).toHaveLength(1);
    expect(own[0]!.createdBy).toBe(w.actors.ma.userId); // the campaign's creator
    expect(links.filter((l) => l.campaign === null).map((l) => l.revoked)).toEqual([
      false,
      false,
      false,
    ]);
    const [m] = await messagesOf(t.conversation);
    expect(m!.text).toContain(`${origin}/dat-lich/`);
  },
  LONG,
);

it('skips link_unavailable without a link origin: no message, no command, quota freed', async () => {
  const gw = gateway();
  const t = await target({ template: 'Dat lich tai {link_dat_lich}', linkOrigin: null });
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'link_unavailable',
    messageId: null,
  });
  expect(await messagesOf(t.conversation)).toEqual([]);
  expect(gw.commands).toHaveLength(0);
  expect(await inCampaignSet(t.ext)).toBe(false);
  expect(await redis.zscore(rateKey(w.accA, 'all'), `${t.ext}:0`)).toBeNull();
});

it('a campaign paused after queueing sends its recipient back to pending', async () => {
  const gw = gateway();
  const t = await target();
  await w.force(t.campaignId, 'paused');
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'pending',
    queuedAt: null,
    messageId: null,
  });
  expect(await messagesOf(t.conversation)).toEqual([]);
  expect(gw.commands).toHaveLength(0);
});

it('a cancelled campaign skips campaign_cancelled', async () => {
  const gw = gateway();
  const t = await target();
  await w.force(t.campaignId, 'cancelled');
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'campaign_cancelled',
  });
  expect(gw.commands).toHaveLength(0);
});

// Cancelled is checked before the 24 h bound: the reason says why it was never sent.
it('a cancelled campaign skips campaign_cancelled even past the queued bound', async () => {
  const gw = gateway();
  const t = await target();
  await w.force(t.campaignId, 'cancelled');
  await w.exec(
    `UPDATE campaign_recipients SET queued_at = now() - interval '25 hours' WHERE id = $1`,
    [t.recipientId],
  );
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'campaign_cancelled',
    messageId: null,
  });
  expect(gw.commands).toHaveLength(0);
});

it('a completed campaign skips campaign_completed', async () => {
  const gw = gateway();
  const t = await target();
  await w.force(t.campaignId, 'completed');
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'campaign_completed',
    messageId: null,
  });
  expect(gw.commands).toHaveLength(0);
});

// An edit moves the campaign out of running (back to approval, then scheduled) and may change its
// audience; one skipPendingRecipients did not reach (no audience change) leaves a queued
// recipient. It must not come back to pending (it would be sent after re-approval even outside
// the new audience): it is skipped audience_changed, and the next start's snapshot re-pends it
// only if it still matches.
it('a campaign edited back to scheduled skips its queued recipient audience_changed', async () => {
  const gw = gateway();
  const t = await target();
  await w.force(t.campaignId, 'scheduled');
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'audience_changed',
    messageId: null,
  });
  expect(await messagesOf(t.conversation)).toEqual([]);
  expect(gw.commands).toHaveLength(0);
  expect(await redis.get(rateKey(w.accA, 'next'))).toBeNull();
});

// The thread is locked before the facts are read: a change committed under the thread lock while
// the send waits (a staff action, a customer writing in) is seen, never read stale and then queued.
it('a thread reopened while the send waits on the thread lock is skipped, no message', async () => {
  const gw = gateway();
  const t = await target();
  let locked!: () => void;
  let release!: () => void;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const reopen = withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`UPDATE conversations SET status = 'open', status_at = now()
      WHERE id = ${t.conversation}::uuid`);
    locked();
    await gate;
  });
  await isLocked;
  const send = run(t.recipientId).then(
    (v) => ({ ok: true, v }),
    (error: unknown) => ({ ok: false, error }),
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  release();
  await reopen;
  expect(await send).toEqual({ ok: true, v: null });
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'open_conversation',
    messageId: null,
  });
  expect(await messagesOf(t.conversation)).toEqual([]);
  expect(gw.commands).toHaveLength(0);
});

// S34-01a: staff opened the thread from the profile and nobody wrote in it yet.
// Marking the empty thread done ("Xong") does not make it one the customer wrote in.
it.each(['waiting', 'done'])(
  'a recipient whose thread is still empty and %s is skipped no_thread, no message',
  async (status) => {
    const gw = gateway();
    const t = await target();
    await w.exec(`UPDATE conversations SET status = $2, last_message_id = NULL WHERE id = $1`, [
      t.conversation,
      status,
    ]);
    expect(await run(t.recipientId)).toBeNull();
    expect(await recipient(t.recipientId)).toMatchObject({
      status: 'skipped',
      reason: 'no_thread',
      messageId: null,
    });
    expect(await messagesOf(t.conversation)).toEqual([]);
    expect(gw.commands).toHaveLength(0);
    expect(await inCampaignSet(t.ext)).toBe(false);
  },
);

it('messageFirst sends the first message of an empty thread', async () => {
  const gw = gateway();
  const t = await target();
  await w.exec(
    `UPDATE conversations SET status = 'waiting', last_message_id = NULL WHERE id = $1`,
    [t.conversation],
  );
  await w.exec(`UPDATE campaigns SET message_first = true WHERE id = $1`, [t.campaignId]);
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({ status: 'sent' });
  expect(await messagesOf(t.conversation)).toHaveLength(1);
  expect(gw.commands).toHaveLength(1);
});

it('a {link_dat_lich} recipient skipped because its thread moved leaves no campaign link', async () => {
  const gw = gateway();
  const t = await target({
    template: 'Dat lich tai {link_dat_lich}',
    linkOrigin: 'https://demo.spa.localhost',
  });
  const other = uuidv7();
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${other}, ${w.tenant}, 'manual', 'Khach khac')`);
    // The database only lets a thread move to the merge target of its customer.
    await tx.execute(sql`UPDATE customers SET merged_into_id = ${other}::uuid, merged_at = now()
      WHERE id = ${t.customer}::uuid`);
    await tx.execute(sql`UPDATE conversations SET customer_id = ${other}::uuid
      WHERE id = ${t.conversation}::uuid`);
  });
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({ status: 'skipped', reason: 'merged' });
  const links = await w.rows<{ id: string }>(sql`SELECT id::text AS id FROM booking_links
    WHERE campaign_id = ${t.campaignId}::uuid`);
  expect(links).toEqual([]);
  expect(gw.commands).toHaveLength(0);
});

it('a kept profile whose merged profile already got this campaign is skipped, no message', async () => {
  const gw = gateway();
  const t = await target();
  const child = uuidv7();
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name,
        merged_into_id, merged_at)
      VALUES (${child}, ${w.tenant}, 'manual', 'Khach phu', ${t.customer}, now())`);
    await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
        channel_account_id, customer_id, conversation_id, status, message_id, message_sent_at,
        queued_at, decided_at)
      VALUES (${uuidv7()}, ${w.tenant}, ${t.campaignId}, ${w.accA}, ${child}, ${t.conversation},
        'sent', ${uuidv7()}, now(), now() - interval '1 hour', now())`);
  });
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'merged',
    messageId: null,
  });
  expect(gw.commands).toHaveLength(0);
  expect(
    await w.rows<{ id: string }>(sql`SELECT id::text AS id FROM messages
      WHERE external_message_id = ${t.ext}::uuid`),
  ).toEqual([]);
});

it('a recipient queued over a day ago without a message is skipped send_expired', async () => {
  const gw = gateway();
  const t = await target();
  await w.exec(
    `UPDATE campaign_recipients SET queued_at = now() - interval '25 hours' WHERE id = $1`,
    [t.recipientId],
  );
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'send_expired',
    messageId: null,
  });
  expect(gw.commands).toHaveLength(0);
});

it('a failing run is delayed, but past a day it skips send_expired instead', async () => {
  const gw = gateway();
  const t = await target();
  expect(await run(t.recipientId, { failFirst: true })).toEqual({ delay: expect.any(Number) });
  expect(await recipient(t.recipientId)).toMatchObject({ status: 'queued', messageId: null });
  const old = Date.now() - 25 * 3_600_000;
  expect(await run(t.recipientId, { failFirst: true, addedAt: old })).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'send_expired',
    messageId: null,
  });
  expect(gw.commands).toHaveLength(0);
});

// A recipient with a message cannot be expired: past the bound with a failing peek, the job is
// delayed (its next run settles the message), never ended with the message left queued.
it(
  'a recipient with a message, old job and failing run is delayed, not dropped',
  async () => {
    gateway();
    const t = await target();
    expect(await run(t.recipientId)).toBeNull();
    // The fake gateway sends inline and settles the recipient: put message and recipient back in
    // flight (message queued without a final result, recipient queued on that same message).
    const sent = await recipient(t.recipientId);
    expect(sent).toMatchObject({ status: 'sent', messageId: expect.any(String) });
    await w.exec(`UPDATE messages SET send_status = 'queued', send_error = NULL WHERE id = $1`, [
      sent?.messageId,
    ]);
    await withTenant(w.tenant, (tx) =>
      tx.execute(sql`UPDATE campaign_recipients SET status = 'queued', reason_code = NULL,
          decided_at = NULL WHERE id = ${t.recipientId}::uuid`),
    );
    const before = await recipient(t.recipientId);
    expect(before).toMatchObject({ status: 'queued', reason: null, messageId: sent?.messageId });
    const old = Date.now() - 25 * 3_600_000;
    expect(await run(t.recipientId, { failFirst: true, addedAt: old })).toEqual({
      delay: expect.any(Number),
    });
    expect(await recipient(t.recipientId)).toEqual(before);
  },
  LONG,
);

// Cancel and audience change reach queued recipients still without a message, never one whose
// message exists (it cannot be recalled; its job settles it).
it('skipPendingRecipients leaves a recipient with a message untouched', async () => {
  gateway();
  const t = await target();
  expect(await run(t.recipientId)).toBeNull();
  const sent = await recipient(t.recipientId);
  expect(sent).toMatchObject({ status: 'sent', messageId: expect.any(String) });
  for (const reason of ['audience_changed', 'campaign_cancelled'] as const)
    await withTenant(w.tenant, (tx) => skipPendingRecipients(tx, t.campaignId, reason));
  expect(await recipient(t.recipientId)).toEqual(sent);
  // Still in flight: queued on a message without a final result is left too.
  await w.exec(`UPDATE messages SET send_status = 'queued', send_error = NULL WHERE id = $1`, [
    sent?.messageId,
  ]);
  await withTenant(w.tenant, (tx) =>
    tx.execute(sql`UPDATE campaign_recipients SET status = 'queued', reason_code = NULL,
        decided_at = NULL WHERE id = ${t.recipientId}::uuid`),
  );
  const queued = await recipient(t.recipientId);
  expect(queued).toMatchObject({ status: 'queued', messageId: sent?.messageId });
  for (const reason of ['audience_changed', 'campaign_cancelled'] as const)
    await withTenant(w.tenant, (tx) => skipPendingRecipients(tx, t.campaignId, reason));
  expect(await recipient(t.recipientId)).toEqual(queued);
});

it('skipPendingRecipients skips a queued recipient without a message; its job then sends nothing', async () => {
  const gw = gateway();
  const t = await target();
  await withTenant(w.tenant, (tx) => skipPendingRecipients(tx, t.campaignId, 'audience_changed'));
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'audience_changed',
    messageId: null,
  });
  expect(await run(t.recipientId)).toBeNull();
  expect(await messagesOf(t.conversation)).toEqual([]);
  expect(gw.commands).toHaveLength(0);
});

// giveUp fails a never-sent campaign message `temporary`: its not-yet-friend slot comes back.
it('a campaign message given up past a day, never sent, gives its quota slot back', async () => {
  const t = await target();
  const { id } = await withTenant(w.tenant, (tx) =>
    queueCampaignMessage(tx, {
      tenantId: w.tenant,
      conversationId: t.conversation,
      accountId: w.accA,
      externalMessageId: t.ext,
      text: 'x',
    }),
  );
  // Attempt 0 was refused retryably (not in flight): the message certainly never left.
  await w.exec(`UPDATE messages SET send_error = 'temporary' WHERE id = $1`, [id]);
  expect((await reserveCampaignQuota(redis, w.accA, `${t.ext}:0`, false)).ok).toBe(true);
  expect(await inCampaignSet(t.ext)).toBe(true);
  const old = Date.now() - 25 * 3_600_000;
  expect(await run(id, { message: true, failFirst: true, addedAt: old })).toBeNull();
  const [m] = await messagesOf(t.conversation);
  expect(m).toMatchObject({ id, status: 'failed' });
  expect(await inCampaignSet(t.ext)).toBe(false);
});

it(
  'a campaign message the gateway refused before sending gives its quota slot back',
  async () => {
    const gw = gateway('invalid_command');
    const t = await target();
    expect(await run(t.recipientId)).toBeNull();
    expect(gw.commands).toHaveLength(1);
    const [m] = await messagesOf(t.conversation);
    expect(m).toMatchObject({ origin: 'campaign', status: 'failed' });
    expect(await inCampaignSet(t.ext)).toBe(false);
    expect(await redis.zscore(rateKey(w.accA, 'all'), `${t.ext}:0`)).toBeNull();
  },
  LONG,
);

/** A campaign message of `t` whose attempt 0 ended retry not_connected (it never left): the
 * message.send job retries it as attempt 1; its quota slot is still held under attempt 0. */
async function retryState(t: Target) {
  const { id } = await withTenant(w.tenant, async (tx) => {
    const made = await queueCampaignMessage(tx, {
      tenantId: w.tenant,
      conversationId: t.conversation,
      accountId: w.accA,
      externalMessageId: t.ext,
      text: `Uu dai ${uuidv7()}`,
    });
    await tx.execute(sql`UPDATE campaign_recipients SET message_id = ${made.id}::uuid,
        message_sent_at = ${made.sentAt}::timestamptz WHERE id = ${t.recipientId}::uuid`);
    return made;
  });
  await w.exec(
    `UPDATE messages SET send_attempts = 1, send_error = 'not_connected' WHERE id = $1`,
    [id],
  );
  expect((await reserveCampaignQuota(redis, w.accA, `${t.ext}:0`, false)).ok).toBe(true);
  return id;
}
const sendErrorOf = async (id: string) =>
  (
    await w.rows<{ error: string | null }>(
      sql`SELECT send_error AS error FROM messages WHERE id = ${id}::uuid`,
    )
  )[0]?.error;

it('a campaign retry after the send window closed is not pushed: failed, recipient skipped', async () => {
  const gw = gateway();
  const t = await target();
  const id = await retryState(t);
  expect(await run(id, { message: true, now: NIGHT })).toBeNull();
  expect(gw.commands).toHaveLength(0);
  const [m] = await messagesOf(t.conversation);
  expect(m).toMatchObject({ id, status: 'failed' });
  expect(await sendErrorOf(id)).toBe('not_connected');
  const r = await recipient(t.recipientId);
  expect(r).toMatchObject({ status: 'skipped', messageId: id });
  expect(r?.reason).toMatch(/^(outside_window|window_closed)$/);
  expect(await inCampaignSet(t.ext)).toBe(false);
  expect(await redis.zscore(rateKey(w.accA, 'all'), `${t.ext}:1`)).toBeNull();
});

it('a campaign retry of a cancelled campaign is not pushed: skipped campaign_cancelled', async () => {
  const gw = gateway();
  const t = await target();
  const id = await retryState(t);
  await w.force(t.campaignId, 'cancelled');
  expect(await run(id, { message: true })).toBeNull();
  expect(gw.commands).toHaveLength(0);
  expect((await messagesOf(t.conversation))[0]).toMatchObject({ id, status: 'failed' });
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'campaign_cancelled',
  });
  expect(await inCampaignSet(t.ext)).toBe(false);
});

// The rules of a retry are checked before the limiter, then again in the claim's own transaction
// (#1156 review round 7): a change committed between the two (the run's transactions 1 and 2,
// after load) is seen there, so the retry is never pushed and its reservations come back.
it('a campaign retry whose customer opts out after the first check is not pushed', async () => {
  const gw = gateway();
  const t = await target();
  const id = await retryState(t);
  const optOut = async (n: number) => {
    if (n !== 2) return;
    await w.exec(
      `INSERT INTO opt_outs (tenant_id, customer_id, status, source, changed_by, changed_at)
       VALUES ($1, $2, 'opted_out', 'staff', $3, now())`,
      [w.tenant, t.customer, w.actors.owner.userId],
    );
  };
  expect(await run(id, { message: true, beforeTx: optOut })).toBeNull();
  expect(gw.commands).toHaveLength(0);
  expect((await messagesOf(t.conversation))[0]).toMatchObject({ id, status: 'failed' });
  expect(await sendErrorOf(id)).toBe('not_connected');
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'opted_out',
    messageId: id,
  });
  expect(await inCampaignSet(t.ext)).toBe(false);
  expect(await redis.zscore(rateKey(w.accA, 'all'), `${t.ext}:1`)).toBeNull();
});

it('a campaign retry paused after the first check waits: no push, nothing held', async () => {
  const gw = gateway();
  const t = await target();
  const id = await retryState(t);
  const pause = async (n: number) => {
    if (n === 2) await w.force(t.campaignId, 'paused');
  };
  expect(await run(id, { message: true, beforeTx: pause })).toEqual({ delay: SEND_RETRY_BASE_MS });
  expect(gw.commands).toHaveLength(0);
  expect((await messagesOf(t.conversation))[0]).toMatchObject({ id, status: 'queued' });
  expect(await sendErrorOf(id)).toBe('not_connected');
  expect(await recipient(t.recipientId)).toMatchObject({ status: 'queued', messageId: id });
  expect(await redis.zscore(rateKey(w.accA, 'all'), `${t.ext}:1`)).toBeNull();
  expect(await inCampaignSet(t.ext)).toBe(false);
});

it('a campaign retry past the retry window fails and gives its quota slot back', async () => {
  const gw = gateway();
  const t = await target();
  const id = await retryState(t);
  const addedAt = Date.now() - CAMPAIGN_RETRY_WINDOW_MS - 60_000;
  expect(await run(id, { message: true, addedAt })).toBeNull();
  expect(gw.commands).toHaveLength(0);
  expect((await messagesOf(t.conversation))[0]).toMatchObject({ id, status: 'failed' });
  expect(await inCampaignSet(t.ext)).toBe(false);
});

it(
  'a campaign retry that waited 40 minutes for its turn is still pushed',
  async () => {
    const gw = gateway();
    const id = await retryState(await target());
    expect(await run(id, { message: true, addedAt: Date.now() - 40 * 60_000 })).toBeNull();
    expect(gw.commands).toHaveLength(1);
  },
  LONG,
);

it(
  'a campaign retry whose rules still hold is pushed as attempt 1',
  async () => {
    const gw = gateway();
    const t = await target();
    const id = await retryState(t);
    expect(await run(id, { message: true })).toBeNull();
    expect(gw.commands).toHaveLength(1);
    expect(gw.commands[0]).toMatchObject({
      attempt: 1,
      command: { externalMessageId: t.ext, origin: 'campaign' },
    });
    expect((await messagesOf(t.conversation))[0]).toMatchObject({ id, status: 'sent' });
    expect(await recipient(t.recipientId)).toMatchObject({ status: 'sent', messageId: id });
  },
  LONG,
);

it(
  'a campaign retry to a stranger waits 5 minutes after the last stranger',
  async () => {
    const gw = gateway();
    const t = await target();
    const id = await retryState(t);
    const limit = UNFRIENDED_LIMIT as { minGapMs: number };
    const before = limit.minGapMs;
    const other = `${uuidv7()}:0`;
    expect((await reserveCampaignQuota(redis, w.accA, other, false)).ok).toBe(true);
    limit.minGapMs = 300_000;
    try {
      const wait = await run(id, { message: true });
      expect(JSON.stringify(wait)).toMatch(/2[89]\d{4}|300000/);
      expect(gw.commands).toHaveLength(0);
    } finally {
      limit.minGapMs = before;
      await releaseCampaignQuota(redis, w.accA, other);
    }
  },
  LONG,
);

/** A campaign message of `t` whose attempt 0 was claimed by prepareCampaignSend but never pushed
 * (the run died before the push, or was delayed): IN_FLIGHT, no gateway claim, its quota slot and
 * limiter slot still held under attempt 0. The campaign.send re-run settles it (peek -> settle). */
async function claimedState(t: Target) {
  const id = await retryState(t);
  await w.exec(`UPDATE messages SET send_attempts = 1, send_error = 'unknown' WHERE id = $1`, [id]);
  const held = await reserveSend(redis, w.accA, `${t.ext}:0`, CORE_SEND_LIMITS);
  expect(held.ok).toBe(true);
  return id;
}
const optOutCustomer = (customer: string) =>
  w.exec(
    `INSERT INTO opt_outs (tenant_id, customer_id, status, source, changed_by, changed_at)
     VALUES ($1, $2, 'opted_out', 'staff', $3, now())`,
    [w.tenant, customer, w.actors.owner.userId],
  );

// #1156 review round 8: the settle of an attempt 0 the gateway never took rechecks the rules,
// like a retry, so a change committed after prepareCampaignSend is seen before the push.
it('a claimed attempt 0 whose customer opted out before the push is not pushed on re-run', async () => {
  const gw = gateway();
  const t = await target();
  const id = await claimedState(t);
  await optOutCustomer(t.customer);
  expect(await run(t.recipientId)).toBeNull();
  expect(gw.commands).toHaveLength(0);
  expect((await messagesOf(t.conversation))[0]).toMatchObject({ id, status: 'failed' });
  expect(await sendErrorOf(id)).toBe('temporary');
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'opted_out',
    messageId: id,
  });
  expect(await inCampaignSet(t.ext)).toBe(false);
  expect(await redis.zscore(rateKey(w.accA, 'all'), `${t.ext}:0`)).toBeNull();
  // Fenced: the command a dead run may have left in the list can never go out.
  expect(await redis.get(zaloSendClaimKey(w.accA, t.ext, 0))).toBe('core');
});

it('a claimed attempt 0 re-run after the send window closed is not pushed: skipped', async () => {
  const gw = gateway();
  const t = await target();
  const id = await claimedState(t);
  expect(await run(t.recipientId, { now: NIGHT })).toBeNull();
  expect(gw.commands).toHaveLength(0);
  expect((await messagesOf(t.conversation))[0]).toMatchObject({ id, status: 'failed' });
  const r = await recipient(t.recipientId);
  expect(r).toMatchObject({ status: 'skipped', messageId: id });
  expect(r?.reason).toMatch(/^(outside_window|window_closed)$/);
  expect(await inCampaignSet(t.ext)).toBe(false);
});

it('a claimed attempt 0 of a campaign cancelled before the push is not pushed on re-run', async () => {
  const gw = gateway();
  const t = await target();
  const id = await claimedState(t);
  await w.force(t.campaignId, 'cancelled');
  expect(await run(t.recipientId)).toBeNull();
  expect(gw.commands).toHaveLength(0);
  expect((await messagesOf(t.conversation))[0]).toMatchObject({ id, status: 'failed' });
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'campaign_cancelled',
  });
  expect(await inCampaignSet(t.ext)).toBe(false);
});

it(
  'a claimed attempt 0 whose rules still hold is pushed once on re-run',
  async () => {
    const gw = gateway();
    const t = await target();
    const id = await claimedState(t);
    expect(await run(t.recipientId)).toBeNull();
    expect(gw.commands).toHaveLength(1);
    expect(gw.commands[0]).toMatchObject({
      attempt: 0,
      command: { externalMessageId: t.ext, origin: 'campaign' },
    });
    expect((await messagesOf(t.conversation))[0]).toMatchObject({ id, status: 'sent' });
    expect(await recipient(t.recipientId)).toMatchObject({ status: 'sent', messageId: id });
  },
  LONG,
);

it(
  'a claimed attempt 0 of a campaign paused before the push is fenced, not pushed',
  async () => {
    const gw = gateway();
    const t = await target();
    const id = await claimedState(t);
    await w.force(t.campaignId, 'paused');
    expect(await run(t.recipientId)).toHaveProperty('delay');
    expect(gw.commands).toHaveLength(0);
    expect((await messagesOf(t.conversation))[0]).toMatchObject({ id, status: 'queued' });
    expect(await recipient(t.recipientId)).toMatchObject({ status: 'queued', messageId: id });
    expect(await redis.get(zaloSendClaimKey(w.accA, t.ext, 0))).toBe('core');
  },
  LONG,
);

it(
  'a claimed attempt 0 the gateway already took is settled from its reply, even after an opt-out',
  async () => {
    const t = await target();
    const id = await claimedState(t);
    await redis.set(zaloSendClaimKey(w.accA, t.ext, 0), ZALO_SEND_CLAIM_GATEWAY, 'EX', 600);
    const reply = sendResultSchema.parse({
      status: 'sent',
      tenantId: w.tenant,
      channelAccountId: w.accA,
      externalMessageId: t.ext,
      externalEventId: uuidv7(),
      cliMsgId: null,
      sentAt: new Date().toISOString(),
    });
    await redis.set(zaloSendReplyKey(w.accA, t.ext, 0), JSON.stringify(reply), 'EX', 600);
    await optOutCustomer(t.customer);
    expect(await run(t.recipientId)).toBeNull();
    expect((await messagesOf(t.conversation))[0]).toMatchObject({ id, status: 'sent' });
    // The skip of the recheck was rolled back: the message did go out, its recipient is sent.
    expect(await recipient(t.recipientId)).toMatchObject({ status: 'sent', messageId: id });
  },
  LONG,
);

it(
  'a staff message retry at 21:00 VN is pushed: campaign rules never apply to it',
  async () => {
    const gw = gateway();
    const t = await target();
    const ext = uuidv7();
    ownKeys(w.accA, ext);
    const owner = w.actors.owner.userId;
    const scope = verifiedScope({ all: true, branchIds: [], assigned: false, own: false });
    const access: SendAccess = { userId: owner, send: scope, queueReach: undefined };
    const text = `Chi oi ${uuidv7()}`;
    secrets.push(text);
    const { row } = await withTenant(w.tenant, (tx) =>
      queueOutboundMessage(
        tx,
        access,
        {
          tenantId: w.tenant,
          userId: owner,
          conversationId: t.conversation,
          externalMessageId: ext,
          text,
        },
        new AuditWriter(),
      ),
    );
    const id = row.message.id;
    await w.exec(
      `UPDATE messages SET send_attempts = 1, send_error = 'not_connected' WHERE id = $1`,
      [id],
    );
    expect(await run(id, { message: true, priority: 'manual', now: NIGHT })).toBeNull();
    expect(gw.commands).toHaveLength(1);
    expect(gw.commands[0]).toMatchObject({
      attempt: 1,
      command: { externalMessageId: ext, origin: 'staff' },
    });
    const sent = (await messagesOf(t.conversation)).find((m) => m.id === id);
    expect(sent).toMatchObject({ origin: 'staff', status: 'sent' });
    expect(await recipient(t.recipientId)).toMatchObject({ status: 'queued', messageId: null });
  },
  LONG,
);

it('a customer who wrote in after queueing is skipped (care first), with no command', async () => {
  const gw = gateway();
  const t = await target();
  await w.exec(
    `UPDATE conversations SET status = 'open', status_at = now(), last_inbound_at = now()
     WHERE id = $1`,
    [t.conversation],
  );
  expect(await run(t.recipientId)).toBeNull();
  const r = await recipient(t.recipientId);
  expect(r?.status).toBe('skipped');
  expect(['open_conversation', 'recent_contact']).toContain(r?.reason);
  expect(await messagesOf(t.conversation)).toEqual([]);
  expect(gw.commands).toHaveLength(0);
});

it('a customer opted out on another profile of its merge lineage is skipped opted_out', async () => {
  const gw = gateway();
  const t = await target({ optedOutChild: true });
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({ status: 'skipped', reason: 'opted_out' });
  expect(gw.commands).toHaveLength(0);
});

it('a merge that commits while the send waits on the customer lock skips merged, no message', async () => {
  const gw = gateway();
  const t = await target();
  const kept = uuidv7();
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${kept}, ${w.tenant}, 'manual', 'Khach giu')`);
  });
  // The merge holds the customer row lock and moves the thread to the kept profile; the send starts
  // and blocks, then the merge commits.
  let locked!: () => void;
  let release!: () => void;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const merge = withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`UPDATE customers SET merged_into_id = ${kept}::uuid, merged_at = now()
      WHERE id = ${t.customer}::uuid`);
    await tx.execute(sql`UPDATE conversations SET customer_id = ${kept}::uuid
      WHERE id = ${t.conversation}::uuid`);
    locked();
    await gate;
  });
  await isLocked;
  const send = run(t.recipientId).then(
    (v) => ({ ok: true, v }),
    (error: unknown) => ({ ok: false, error }),
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  release();
  await merge;
  expect(await send).toEqual({ ok: true, v: null });
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'merged',
    messageId: null,
  });
  expect(await messagesOf(t.conversation)).toEqual([]);
  expect(gw.commands).toHaveLength(0);
  expect(await inCampaignSet(t.ext)).toBe(false);
});

it('at 21:00 VN the recipient goes back to pending, nothing is sent', async () => {
  const gw = gateway();
  const t = await target();
  expect(await run(t.recipientId, { now: NIGHT })).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({ status: 'pending', queuedAt: null });
  expect(await messagesOf(t.conversation)).toEqual([]);
  expect(gw.commands).toHaveLength(0);
  expect(await inCampaignSet(t.ext)).toBe(false);
  // Dropped by the recheck before the limiter: no gap is left for the account's staff sends.
  expect(await redis.get(rateKey(w.accA, 'next'))).toBeNull();
  expect(await redis.zscore(rateKey(w.accA, 'all'), `${t.ext}:0`)).toBeNull();
  const manual = await reserveSend(redis, w.accA, `${uuidv7()}:0`, CORE_SEND_LIMITS);
  expect(manual).toEqual({ ok: true });
});

it(
  'running the job twice pushes once and keeps message_id',
  async () => {
    const gw = gateway();
    const t = await target();
    expect(await run(t.recipientId)).toBeNull();
    const first = (await recipient(t.recipientId))?.messageId;
    expect(first).toBeTruthy();
    expect(await run(t.recipientId)).toBeNull();
    expect(gw.commands).toHaveLength(1);
    expect((await recipient(t.recipientId))?.messageId).toBe(first);
    expect(await messagesOf(t.conversation)).toHaveLength(1);
  },
  LONG,
);

it(
  'a gateway that never took the first push: the re-run sends once, same message_id',
  async () => {
    const t = await target();
    // No gateway: attempt 0 is fenced (never sendable) and the job is delayed for a retry.
    const first = await run(t.recipientId);
    expect(first).toEqual({ delay: expect.any(Number) });
    const messageId = (await recipient(t.recipientId))?.messageId;
    expect(messageId).toBeTruthy();
    const gw = gateway();
    await redis.del(rateKey(w.accA, 'next')); // the test opens the gap
    expect(await run(t.recipientId)).toBeNull();
    expect(gw.commands).toHaveLength(1);
    expect(gw.commands[0]!.command.externalMessageId).toBe(t.ext);
    expect((await recipient(t.recipientId))?.messageId).toBe(messageId);
    const list = await messagesOf(t.conversation);
    expect(list).toHaveLength(1);
    expect(list[0]!.status).toBe('sent');
  },
  LONG,
);

it('3 campaign sends in the hour delay the 4th with no command; a staff send still fits', async () => {
  const gw = gateway();
  const t = await target();
  const [s, us] = await redis.time();
  const now = Number(s) * 1000 + Math.floor(Number(us) / 1000);
  await redis.zadd(
    campaignKey(w.accA),
    ...[1, 2, 3].flatMap((i) => [now - (40 - 10 * i) * MIN, `seed-${i}`]),
  );
  const result = await run(t.recipientId);
  expect(result).toEqual({ delay: expect.any(Number) });
  const waited = (result as { delay: number }).delay;
  expect(waited).toBeGreaterThan(25 * MIN);
  expect(waited).toBeLessThanOrEqual(31 * MIN);
  expect(gw.commands).toHaveLength(0);
  expect(await recipient(t.recipientId)).toMatchObject({ status: 'queued', messageId: null });
  expect(await messagesOf(t.conversation)).toEqual([]);
  expect(await redis.zscore(rateKey(w.accA, 'all'), `${t.ext}:0`)).toBeNull();
  const manual = await reserveSend(redis, w.accA, `${uuidv7()}:0`, CORE_SEND_LIMITS);
  expect(manual).toEqual({ ok: true });
});

it('a recipient of another tenant on a job of this tenant changes nothing', async () => {
  const gw = gateway();
  const foreign = await w.create('foreign');
  const id = uuidv7();
  await withTenant(w.otherTenant, async (tx) => {
    const { rows } = await tx.execute<{ account: string; branch: string }>(sql`SELECT
        channel_account_id::text AS account, branch_id::text AS branch
      FROM campaigns WHERE id = ${foreign.id}::uuid`);
    const { account, branch } = rows[0]!;
    const customer = uuidv7();
    const conversation = uuidv7();
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${customer}, ${w.otherTenant}, 'manual', 'Khach B')`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at, last_message_id)
      VALUES (${conversation}, ${w.otherTenant}, ${branch}, ${account}, ${customer}, 'user',
        ${`thr-${uuidv7()}`}, 'done', now(), now(), ${uuidv7()})`);
    await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
        channel_account_id, customer_id, conversation_id, status, queued_at)
      VALUES (${id}, ${w.otherTenant}, ${foreign.id}, ${account}, ${customer}, ${conversation},
        'queued', now())`);
  });
  const before = await recipient(id, w.otherTenant);
  expect(await run(id, { tenantId: w.tenant })).toBeNull();
  expect(await recipient(id, w.otherTenant)).toEqual(before);
  expect(before).toMatchObject({ status: 'queued', messageId: null });
  expect(gw.commands).toHaveLength(0);
});

it(
  'with 200 campaign.send jobs waiting, a staff message reaches the gateway first; no text logged',
  async () => {
    await drain();
    const gw = gateway();
    const c = await w.create('ma');
    await w.force(c.id, 'running');
    const template = `Khuyen mai ${uuidv7()} {ten_khach}`;
    secrets.push(template.replace('{ten_khach}', '').trim());
    await w.exec(`UPDATE campaigns SET template = $2 WHERE id = $1`, [c.id, template]);
    const made = await w.exec(
      `WITH c AS (
         INSERT INTO customers (id, tenant_id, source, full_name)
         SELECT gen_random_uuid(), $1, 'manual', 'Bulk ' || g FROM generate_series(1, 200) g
         RETURNING id),
       v AS (
         INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
           thread_type, thread_id, status, status_at, last_message_at, last_message_id)
         SELECT gen_random_uuid(), $1, $2, $3, c.id, 'user', 'thr-' || c.id, 'done',
           now() - interval '3 days', now() - interval '3 days', gen_random_uuid() FROM c
         RETURNING id, customer_id)
       INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
         conversation_id, status, queued_at)
       SELECT gen_random_uuid(), $1, $4, $3, v.customer_id, v.id, 'queued', now() FROM v
       RETURNING id::text AS id, customer_id::text AS customer`,
      [w.tenant, w.A, w.accA, c.id],
    );
    const ids = (made.rows as { id: string; customer: string }[]).map((r) => r.id);
    expect(ids).toHaveLength(200);
    for (const r of made.rows as { customer: string }[])
      ownKeys(w.accA, uuidv5(`${c.id}/${r.customer}`, uuidv5.URL));
    await withTenant(w.tenant, async (tx) => {
      const ref = await verifyAccount(tx, w.accA, accountOfTenant);
      for (const recipientId of ids)
        await enqueue(
          tx,
          { tenantId: w.tenant, type: 'campaign.send', version: 1, data: { recipientId } },
          ref,
        );
    });
    // The staff message: a thread of its own on account A, queued after the 200 jobs.
    const t = await target();
    const ext = uuidv7();
    ownKeys(w.accA, ext);
    const text = `Chi oi ${uuidv7()}`;
    secrets.push(text);
    const owner = w.actors.owner.userId;
    const scope = verifiedScope({ all: true, branchIds: [], assigned: false, own: false });
    const access: SendAccess = { userId: owner, send: scope, queueReach: undefined };
    const { row: manual } = await withTenant(w.tenant, (tx) =>
      queueOutboundMessage(
        tx,
        access,
        {
          tenantId: w.tenant,
          userId: owner,
          conversationId: t.conversation,
          externalMessageId: ext,
          text,
        },
        new AuditWriter(),
      ),
    );
    // Closed for an hour while the relay queues all 201 jobs: nothing can start.
    const [s, us] = await redis.time();
    const now = Number(s) * 1000 + Math.floor(Number(us) / 1000);
    await redis.set(rateKey(w.accA, 'next'), now + 60 * MIN, 'PX', 60 * MIN);
    const queue = new Queue(sendQueueName(w.accA), {
      connection: redisOptions(config.redis),
      prefix: QUEUE_PREFIX,
    });
    try {
      await startSendWorker();
      // The relay publishes in outbox order: once the staff job is queued, all 200 are too.
      const eventId = (
        await w.rows<{ id: string }>(sql`SELECT id::text AS id FROM outbox_events
          WHERE event_type = 'queue.job' AND payload->'data'->>'messageId' = ${manual.message.id}`)
      )[0]!.id;
      await vi.waitFor(
        async () =>
          expect(await queue.getJob(relayJobId({ tenantId: w.tenant, id: eventId }))).toBeDefined(),
        { timeout: LONG, interval: 200 },
      );
      expect(gw.commands).toHaveLength(0);
      // Opening: a fresh worker, the limiter keys and the queue's rate limit removed.
      await stopWorker();
      await redis.del(...limiterKeys(w.accA));
      await queue.removeRateLimitKey();
      await startSendWorker();
      await eventually(() => expect(gw.commands.length).toBeGreaterThanOrEqual(1));
      expect(gw.commands[0]!.command).toMatchObject({
        externalMessageId: ext,
        origin: 'staff',
        priority: 'manual',
      });
      await stopWorker();
    } finally {
      await queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close();
      await redis.srem(SEND_QUEUES_KEY, sendQueueName(w.accA));
      await redis.del(`${QUEUE_PREFIX}:${sendQueueName(w.accA)}:limiter`);
    }
    for (const secret of ['Bulk 1', 'Bulk 200']) expect(raw).not.toContain(secret);
  },
  3 * LONG,
);

// S6-10b: a final result evaluates its campaign right after it is committed.
it('a final failed result auto-pauses the campaign at the threshold', async () => {
  const gw = gateway('blocked');
  const t = await target();
  // 9 settled results, 2 failed, older than the one this run decides.
  for (let i = 0; i < 9; i += 1) {
    const customer = uuidv7();
    const conversation = uuidv7();
    await withTenant(w.tenant, async (tx) => {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
        VALUES (${customer}, ${w.tenant}, 'manual', 'Khach cu')`);
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at, last_message_id)
        VALUES (${conversation}, ${w.tenant}, ${w.A}, ${w.accA}, ${customer}, 'user',
          ${`thr-${uuidv7()}`}, 'done', now(), now(), ${uuidv7()})`);
    });
    await w.exec(
      `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
         conversation_id, status, reason_code, queued_at, decided_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() - interval '1 hour',
         now() - ($9::int * interval '1 minute'))`,
      [
        uuidv7(),
        w.tenant,
        t.campaignId,
        w.accA,
        customer,
        conversation,
        i < 2 ? 'failed' : 'sent',
        i < 2 ? 'temporary' : null,
        10 - i,
      ],
    );
  }
  expect(await run(t.recipientId)).toBeNull();
  expect(gw.commands).toHaveLength(1);
  expect(await recipient(t.recipientId)).toMatchObject({ status: 'failed', reason: 'blocked' });
  // 3 failed of 10 = 30 % > 10 %.
  const [c] = await w.rows<{ status: string; reason: string | null }>(sql`SELECT status,
      pause_reason AS reason FROM campaigns WHERE id = ${t.campaignId}::uuid`);
  expect(c).toEqual({ status: 'auto_paused', reason: 'error_rate' });
  const audits = await w.rows<{ actor: string; after: unknown }>(sql`SELECT actor_kind AS actor,
      after FROM audit_logs WHERE object_id = ${t.campaignId}::uuid AND action = 'campaign.stopped'`);
  expect(audits).toEqual([{ actor: 'system', after: { reason: 'error_rate' } }]);
});

// US-CMP-26: a campaign with an image sends ONE captioned photo per recipient; every recipient's
// attachment points at the campaign's one stored object.
async function withImage(t: Target): Promise<string> {
  const { storage } = mediaStorageFixture();
  const key = storage.campaignImageKey(w.tenant, w.A, uuidv7());
  await storage.putObject(w.tenant, key, PNG_1X1, 'image/png');
  await w.exec(
    `UPDATE campaigns SET image_key = $2, image_mime = 'image/png', image_size = $3,
       image_width = 1, image_height = 1 WHERE id = $1`,
    [t.campaignId, key, PNG_1X1.byteLength],
  );
  return key;
}
const photosOf = (conversation: string) =>
  w.rows<{ kind: string; text: string; status: string; key: string; size: number }>(sql`SELECT
      m.content_kind AS kind, m.text, m.send_status AS status, a.storage_key AS key,
      a.size_bytes::int AS size
    FROM messages m JOIN attachments a ON a.tenant_id = m.tenant_id AND a.message_id = m.id
    WHERE m.conversation_id = ${conversation}::uuid AND m.direction = 'outbound'`);

it(
  'an image campaign sends one captioned photo per recipient from one stored object',
  async () => {
    const gw = gateway();
    const t = await target();
    const key = await withImage(t);
    expect(await run(t.recipientId)).toBeNull();
    expect(gw.commands).toHaveLength(1);
    const [photo] = await photosOf(t.conversation);
    expect(photo).toMatchObject({ kind: 'photo', status: 'sent', key, size: PNG_1X1.byteLength });
    expect(photo!.text).not.toContain('{ten_khach}');
    expect(gw.commands[0]!.command.content).toEqual({
      type: 'image',
      mimeType: 'image/png',
      sizeBytes: PNG_1X1.byteLength,
      sha256: createHash('sha256').update(PNG_1X1).digest('hex'),
      caption: photo!.text,
    });
  },
  LONG,
);

it(
  'a retried campaign photo keeps one message, one attachment and the caption',
  async () => {
    const failing = gateway('temporary');
    const t = await target();
    await withImage(t);
    expect(await run(t.recipientId)).toMatchObject({ delay: expect.any(Number) });
    const [first] = await photosOf(t.conversation);
    await failing.stop();
    gateways.splice(0);
    await redis.del(...limiterKeys(w.accA));
    const gw = gateway();
    expect(await run(first ? await messageId(t.conversation) : '', { message: true })).toBeNull();
    expect(gw.commands).toHaveLength(1);
    expect(gw.commands[0]!.attempt).toBe(1);
    expect(gw.commands[0]!.command.content).toMatchObject({ type: 'image', caption: first!.text });
    expect(await photosOf(t.conversation)).toEqual([{ ...first, status: 'sent' }]);
  },
  LONG,
);
const messageId = async (conversation: string) => (await messagesOf(conversation))[0]!.id;

// Nothing was pushed, so the recipient is never counted as sent: attempt 0 is retried.
it(
  'a photo that cannot be loaded on attempt 0 is retried, never recorded as sent',
  async () => {
    const gw = gateway();
    const t = await target();
    await withImage(t);
    const failed = await run(t.recipientId, {
      loadMedia: () => Promise.reject(new Error('TEST_STORAGE_DOWN')),
    });
    expect(failed).toMatchObject({ delay: expect.any(Number) });
    expect(gw.commands).toHaveLength(0);
    expect(await recipient(t.recipientId)).toMatchObject({ status: 'queued' });
    const [queued] = await photosOf(t.conversation);
    expect(queued).toMatchObject({ status: 'queued' });
    const id = await messageId(t.conversation);
    expect(await sendErrorOf(id)).toBe('temporary');

    await redis.del(...limiterKeys(w.accA));
    expect(await run(id, { message: true })).toBeNull();
    expect(gw.commands).toHaveLength(1);
    expect(gw.commands[0]!.attempt).toBe(1);
    expect(await recipient(t.recipientId)).toMatchObject({ status: 'sent' });
  },
  LONG,
);
