// S3-20e (S3-20 gate; brainstorm D2, D3; permissions.md §7.1 items 2, 2b, 2c, 2g, §8 last line;
// US-PUSH-03…05, US-INB-09/10/12/14; CLAUDE.md invariants 1, 2, 7, 10): push recipients compared
// with the SAME table as the realtime matrix (support/recipient-expectations.ts over the
// independent chat model), never with production code. The S2-19a chat world (two tenants, every
// actor of chat-world.ts, fixed conversations whose assignees are known before any job), one push
// device per actor of tenant A and for an owner of tenant B, each on a live session (devices
// encrypted for real like push-world.ts addDevice; synthetic endpoints, never a push service).
// The real runners of createPushDeliveryHandlers run over the Compose Postgres (spa_app, RLS) and
// Valkey with a real PermissionsService; only the transport is injected (through deps, never
// vi.mock): it records (endpoint → actor key, conversation key, kind) read from the payload JSON
// and keeps neither endpoint nor payload. Limits are injected wide (cap 100 / hour, cooldown 1 s)
// and the tenant's claim keys are deleted before each step, so only the recipient rule decides.
// Lock-screen privacy is on for both tenants (every recorded payload is the generic copy).
//   push.deliver (a fresh customer message per fixture conversation): message / queue
//   push.notify (a mention / assigned / sla row per actor x 1-1 conversation of its tenant)
// Negative proof D3: deliverToRecipients with every live candidate and NO conversationVisible
// filter is reported for exactly the actors with a device whose cell the table says 0; the real
// runner (filtered) then has no deviation. "Just revoked": the Sale role loses chat.queue, the
// next queue push skips its holders, and comes back once the grant is restored.
// PUSH_MATRIX_OUT=<file> writes the ledger [{kind, who, conv, expected, actual}] (fixture keys and
// counts only: no endpoint, no payload, no id).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createLogger } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPushDeliveryHandlers,
  deliverToRecipients,
  type PushDeliveryDeps,
  type PushJob,
} from '../../src/modules/push/push-delivery.js';
import {
  subscriptionCandidates,
  tenantPushPrivacy,
} from '../../src/modules/push/push-delivery.repository.js';
import {
  PRIVATE_PUSH_BODY,
  GENERIC_PUSH_TITLE,
  type NotificationPushKind,
} from '../../src/modules/push/push-payload.js';
import type { PushTransport } from '../../src/modules/push/push-transport.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { updateTenantProfile } from '../../src/modules/tenant/tenant.repository.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import {
  asSeenBy,
  type BuiltConv,
  CHAT_COLUMNS,
  type DocMatrix,
  type TenantKey,
} from '../support/chat-access.js';
import {
  buildChatWorld,
  type ChatActorRef,
  type ChatFixture,
  type ChatWorld,
} from '../support/chat-world.js';
import { parsePermissionsDoc, type TenantWorld } from '../support/permission-world.js';
import { addDevice, pushCrypto } from '../support/push-world.js';
import { expectedCopies } from '../support/recipient-expectations.js';
import { bindHost, config, openSession } from '../support/session-http.js';

const matrix = parsePermissionsDoc();
const redis = new Redis(redisOptions(config.redis));
redis.on('error', () => undefined);
const permissions = new PermissionsService(new PermissionCache(redis));
const sink = { write: () => undefined };

// ---- recording transport (no push service, nothing secret kept) --------------------------------
interface Sent {
  readonly who: string;
  readonly conv: string;
  readonly kind: string;
  /** The payload is the generic lock-screen copy (privacy on). */
  readonly private: boolean;
}
const sent: Sent[] = [];
/** Synthetic endpoint → actor key; conversation id → fixture key. */
const whoByEndpoint = new Map<string, string>();
const convById = new Map<string, string>();
const transport: PushTransport = async (subscription, payload) => {
  const p = JSON.parse(payload) as Record<string, unknown>;
  sent.push({
    who: whoByEndpoint.get(subscription.endpoint) ?? 'unknown-device',
    conv: convById.get(String(p.id)) ?? 'unknown-conversation',
    kind: String(p.kind),
    private:
      p.title === GENERIC_PUSH_TITLE &&
      p.body === PRIVATE_PUSH_BODY[String(p.kind) as keyof typeof PRIVATE_PUSH_BODY],
  });
  return { statusCode: 201 };
};

const deps: PushDeliveryDeps = {
  config: {
    push: {
      publicKey: 'synthetic-matrix-public-key',
      subject: 'mailto:synthetic@spamkt.vn',
      privateKey: () => 'synthetic-matrix-private-key',
    },
    pushDelivery: { enabled: true, userCap: 100, userWindowS: 3600, cooldownS: 1 },
  },
  permissions,
  crypto: pushCrypto,
  redis,
  logger: createLogger('debug', sink),
  transport,
};
const handlers = createPushDeliveryHandlers(deps);
const deliver = handlers['push.deliver']![1] as JobRunner;
const notify = handlers['push.notify']![1] as JobRunner;
const jobOf = (tenantId: string): PushJob => ({
  tenantId,
  jobId: uuidv7(),
  inTenant: (fn) => withTenant(tenantId, fn),
  delay: async () => {
    throw new Error('UNEXPECTED_DELAY');
  },
  rateLimit: async () => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});

// ---- world -------------------------------------------------------------------------------------
/** A fixture user with its tenant (the model's `tenant` argument); every one holds a device. */
interface Who extends ChatActorRef {
  readonly tenant: TenantKey;
}
let cw: ChatWorld;
let whos: Who[] = [];
const ledger: Cell[] = [];
const tenantOf = (key: TenantKey): TenantWorld => (key === 'a' ? cw.a : cw.b);
const fixture = (key: string): ChatFixture => cw.convs.find((c) => c.key === key)!;

/** A fresh customer text in `conv` (sent now: well under PUSH_MAX_AGE_S); returns its id. */
async function inbound(conv: ChatFixture): Promise<string> {
  const t = tenantOf(conv.tenant);
  const id = uuidv7();
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
        channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id,
        received_at)
      VALUES (${id}, ${t.tenantId}, now(), ${conv.id}, ${conv.accountId}, 'inbound', 'customer',
        'webchat', 'text', 'tin khach moi', ${`z-${uuidv7()}`}, now())`),
  );
  return id;
}

/** An unread notification row of `userId` on `conv` (as push-notify.test.ts writes it). */
async function notification(conv: ChatFixture, userId: string, kind: string): Promise<string> {
  const t = tenantOf(conv.tenant);
  const id = uuidv7();
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO notifications
        (id, tenant_id, user_id, kind, conversation_id, ref_id, dedupe_key)
      VALUES (${id}, ${t.tenantId}, ${userId}, ${kind}, ${conv.id}, ${uuidv7()},
        ${`fixture:${id}`})`),
  );
  return id;
}

async function clearClaims(): Promise<void> {
  for (const t of [cw.a, cw.b]) {
    const keys: string[] = [];
    for await (const batch of redis.scanStream({
      match: `spamkt:push:*${t.tenantId}*`,
      count: 1000,
    })) {
      keys.push(...(batch as string[]));
    }
    if (keys.length > 0) await redis.del(...keys);
  }
}
/** A clean step: no recorded push, no claim key (cooldown / cap) of either tenant. */
async function fresh(): Promise<void> {
  sent.length = 0;
  await clearClaims();
}

/** Deletes a grant of a system role of tenant A as the schema owner (the RBAC revision triggers
 * make the next permission read see it); returns the step that puts it back with its scope. */
async function dropGrant(role: 'sale' | 'technician', permission: string) {
  const roleId = cw.a.roleIds[role];
  const scope = await asOwnerTenant(cw.a.tenantId, async (client) => {
    const res = await client.query<{ scope: string }>(
      'DELETE FROM role_permissions WHERE tenant_id = $1 AND role_id = $2 AND permission_key = $3 RETURNING scope',
      [cw.a.tenantId, roleId, permission],
    );
    if (res.rowCount !== 1) throw new Error(`FIXTURE_GRANT_MISSING ${role} ${permission}`);
    return res.rows[0]!.scope;
  });
  return () =>
    asOwnerTenant(cw.a.tenantId, (client) =>
      client.query(
        'INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES ($1, $2, $3, $4)',
        [cw.a.tenantId, roleId, permission, scope],
      ),
    );
}
/** permissions.md §2 with the `column` cell of `permission` removed (the revoked grant). */
const withoutCell = (permission: string, column: (typeof CHAT_COLUMNS)[number]): DocMatrix => {
  const copy: DocMatrix = Object.fromEntries(Object.entries(matrix).map(([k, v]) => [k, [...v]]));
  copy[permission]![CHAT_COLUMNS.indexOf(column)] = undefined;
  return copy;
};

// ---- comparison --------------------------------------------------------------------------------
interface Cell {
  readonly kind: string;
  readonly who: string;
  readonly conv: string;
  readonly expected: number;
  readonly actual: number;
}
const deviations = (cells: readonly Cell[]) =>
  cells
    .filter((c) => c.expected !== c.actual)
    .map((c) => `${c.kind} ${c.who} ${c.conv}: expected ${c.expected}, got ${c.actual}`);
const got = (who: string, conv: string, kind: string) =>
  sent.filter((s) => s.who === who && s.conv === conv && s.kind === kind).length;
const want = (
  model: DocMatrix,
  kind: NotificationPushKind,
  who: Who,
  conv: BuiltConv,
  listed?: boolean,
) =>
  expectedCopies(model, {
    channel: 'push',
    event: kind,
    tenant: who.tenant,
    actor: who,
    conv: asSeenBy(conv, who.key),
    ...(listed === undefined ? {} : { listed }),
  });
const DELIVER_KINDS = ['message', 'queue'] as const;
const NOTIFY_KINDS = ['mention', 'assigned', 'sla'] as const;

/** push.deliver cells: every device holder x `convs` x message/queue against the table. */
const deliverCells = (model: DocMatrix, convs: readonly ChatFixture[]): Cell[] =>
  whos.flatMap((who) =>
    convs.flatMap((conv) =>
      DELIVER_KINDS.map((kind) => ({
        kind,
        who: who.key,
        conv: conv.key,
        expected: want(model, kind, who, conv),
        actual: got(who.key, conv.key, kind),
      })),
    ),
  );

/** The rows push.notify gets: every actor x every 1-1 conversation of its own tenant. */
const hasRow = (who: Who, conv: BuiltConv) => conv.tenant === who.tenant && conv.thread === 'user';

beforeAll(async () => {
  cw = await buildChatWorld(bindHost, matrix);
  whos = [
    ...cw.actors.map((x): Who => ({ ...x, tenant: 'a' })),
    // An owner of tenant B (chain-wide owner, the sender of B's fixture messages).
    {
      key: 'ownerB',
      assignments: [{ loc: 'chain', role: 'owner' }],
      userId: cw.senders.b,
      tenant: 'b',
    },
  ];
  for (const t of [cw.a, cw.b]) {
    await withTenant(t.tenantId, (tx) =>
      updateTenantProfile(tx, t.tenantId, { pushPrivacy: true }),
    );
    expect(await withTenant(t.tenantId, (tx) => tenantPushPrivacy(tx))).toBe(true);
  }
  for (const who of whos) {
    const t = tenantOf(who.tenant);
    const { sid } = await openSession(t.tenantId, who.userId);
    const device = await addDevice(t, { userId: who.userId, sid });
    whoByEndpoint.set(device.endpoint, who.key);
  }
  for (const conv of cw.convs) convById.set(conv.id, conv.key);
}, 180_000);
afterAll(async () => {
  const file = process.env.PUSH_MATRIX_OUT;
  if (file) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(ledger, null, 1));
  }
  if (cw !== undefined) await clearClaims();
  redis.disconnect();
  await closeDatabase();
});

describe('push recipients = the shared recipient table (same rows as realtime)', () => {
  it('push.deliver: device holder x fixture conversation x message/queue', async () => {
    await fresh();
    for (const conv of cw.convs) {
      await deliver.run({ messageId: await inbound(conv) }, jobOf(tenantOf(conv.tenant).tenantId));
    }
    const cells = deliverCells(matrix, cw.convs);
    ledger.push(...cells);
    expect(deviations(cells)).toEqual([]);
    // Not vacuous, private, and only known devices and conversations.
    expect(cells.some((c) => c.expected === 1) && cells.some((c) => c.expected === 0)).toBe(true);
    expect(sent.length).toBe(cells.reduce((n, c) => n + c.expected, 0));
    expect(sent.every((s) => s.private)).toBe(true);
    expect(sent.filter((s) => s.who.startsWith('unknown') || s.conv.startsWith('unknown'))).toEqual(
      [],
    );
    // Anchors (permissions.md §7.1 items 2, 2c; US-PUSH-04), on what was really sent.
    expect(got('viewOnly', 'q1-queue', 'queue')).toBe(1); // chat.view branch counts as the queue
    expect(sent.filter((s) => s.who === 'viewOnly' && s.conv === 'q3-queue')).toEqual([]);
    expect(got('saleQ1', 'q1-queue', 'queue')).toBe(1);
    expect(sent.filter((s) => s.who === 'saleNoQueue' && s.conv === 'q1-queue')).toEqual([]);
    expect(sent.filter((s) => s.conv === 'q1-group')).toEqual([]); // a group is never pushed
    const tenantA = new Set(whos.filter((w) => w.tenant === 'a').map((w) => w.key));
    expect(sent.filter((s) => s.conv === 'b-q1' && tenantA.has(s.who))).toEqual([]);
    expect(got('ownerB', 'b-q1', 'queue')).toBe(1);

    // Tenant B's message under a job of tenant A: RLS finds no such message, nobody is pushed.
    await fresh();
    await deliver.run({ messageId: await inbound(fixture('b-q1')) }, jobOf(cw.a.tenantId));
    expect(sent).toEqual([]);
  }, 180_000);

  it('push.notify: the row user x 1-1 conversation x mention/assigned/sla', async () => {
    await fresh();
    for (const kind of NOTIFY_KINDS) {
      for (const who of whos) {
        for (const conv of cw.convs.filter((c) => hasRow(who, c))) {
          const notificationId = await notification(conv, who.userId, kind);
          await notify.run({ notificationId }, jobOf(tenantOf(conv.tenant).tenantId));
        }
      }
    }
    const cells: Cell[] = NOTIFY_KINDS.flatMap((kind) =>
      whos.flatMap((who) =>
        cw.convs.map((conv) => ({
          kind,
          who: who.key,
          conv: conv.key,
          expected: want(matrix, kind, who, conv, hasRow(who, conv)),
          actual: got(who.key, conv.key, kind),
        })),
      ),
    );
    ledger.push(...cells);
    expect(deviations(cells)).toEqual([]);
    expect(sent.length).toBe(cells.reduce((n, c) => n + c.expected, 0));
    expect(sent.every((s) => s.private)).toBe(true);
    for (const kind of NOTIFY_KINDS) {
      expect(cells.some((c) => c.kind === kind && c.expected === 1)).toBe(true);
    }
    expect(got('viewOnly', 'q1-other', 'mention')).toBe(1);
    expect(got('viewOnly', 'q3-queue', 'mention')).toBe(0); // its row, but not its branch
    expect(got('saleNoQueue', 'q1-queue', 'sla')).toBe(0); // its row, but no chat.queue
    expect(got('technician', 'q1-tech', 'assigned')).toBe(1);
    expect(got('owner', 'q1-queue', 'assigned')).toBe(0); // reads it, but not an assignee
  }, 300_000);
});

describe('negative proof (D3): no conversationVisible filter is reported cell by cell', () => {
  it('every live candidate, unfiltered: the deviations are exactly the 0-cells with a device', async () => {
    const conv = fixture('q1-queue');
    const job = jobOf(cw.a.tenantId);
    await fresh();
    // Every candidate of tenant A with a push device on a live session (the runner's input),
    // handed straight to the delivery: no liveRecipients / conversationVisible step.
    const candidates = await job.inTenant((tx) => subscriptionCandidates(tx));
    expect([...candidates.keys()].sort()).toEqual(
      whos
        .filter((w) => w.tenant === 'a')
        .map((w) => w.userId)
        .sort(),
    );
    await deliverToRecipients(deps, job, {
      kind: 'queue',
      conversationId: conv.id,
      sentAtMs: Date.now(),
      name: null,
      privacy: true,
      recipients: candidates,
    });
    const bad = deliverCells(matrix, [conv])
      .filter((c) => c.expected !== c.actual)
      .map((c) => `${c.kind} ${c.who} ${c.conv} ${c.expected}->${c.actual}`)
      .sort();
    const zeroWithDevice = whos
      .filter((w) => w.tenant === 'a' && want(matrix, 'queue', w, conv) === 0)
      .map((w) => `queue ${w.key} q1-queue 0->1`)
      .sort();
    expect(zeroWithDevice.length).toBeGreaterThan(0);
    expect(zeroWithDevice).toContain('queue saleNoQueue q1-queue 0->1');
    expect(zeroWithDevice).toContain('queue technician q1-queue 0->1');
    expect(bad).toEqual(zeroWithDevice);

    // The real runner (with the filter) on a fresh message of the same thread: no deviation.
    await fresh();
    await deliver.run({ messageId: await inbound(conv) }, job);
    const cells = deliverCells(matrix, [conv]);
    expect(deviations(cells)).toEqual([]);
    expect(cells.some((c) => c.actual === 1)).toBe(true);
  }, 120_000);
});

describe('just revoked (US-PUSH-03, WSM lesson 13): the next push uses the grant as it is now', () => {
  it('Sale chat.queue removed: no queue push to its Q.1 holder; restored: it comes back', async () => {
    const conv = fixture('q1-queue');
    const job = jobOf(cw.a.tenantId);
    const once = async (model: DocMatrix) => {
      await fresh();
      await deliver.run({ messageId: await inbound(conv) }, job);
      const cells = deliverCells(model, [conv]);
      ledger.push(...cells);
      expect(deviations(cells)).toEqual([]);
    };
    await once(matrix);
    expect(got('saleQ1', 'q1-queue', 'queue')).toBe(1);

    const restore = await dropGrant('sale', 'chat.queue');
    try {
      await once(withoutCell('chat.queue', 'sale'));
      expect(sent.filter((s) => s.who === 'saleQ1')).toEqual([]);
      expect(got('viewOnly', 'q1-queue', 'queue')).toBe(1); // chat.view branch, another role
    } finally {
      await restore();
    }

    await once(matrix);
    expect(got('saleQ1', 'q1-queue', 'queue')).toBe(1);
  }, 120_000);
});
