// S24-03a3: POST /conversations/:id/portal-code over real HTTP + database (CLAUDE.md invariants 1, 2,
// 5, 6, 7, 8). The gateway delivery is replaced by a spy on PortalCodeDeliverer.deliver: no Zalo, no
// Redis command. The code never reaches a reply, log, audit row, outbox payload or message; staff
// read it through the audited reveal.
import { portalConversationCodeSchema, sendResultSchema, zaloVerifyBinding } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DeliveryOutcome } from '../../src/modules/portal/auth/code-delivery.client.js';
import { PortalCodeDeliverer } from '../../src/modules/portal/staff/conversation-portal-code.service.js';
import { withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { send, type Reply } from '../support/http.js';
import { assertNoSecrets } from '../support/secret-scan.js';
import { codeOf, json } from '../support/session-http.js';
import { seedCounterCode } from './counter-code.fixture.js';
import { portalStaffWorld, TERMS, type PortalStaffWorld } from './portal-staff.fixture.js';

let w: PortalStaffWorld;
let accB: string;
let phoneSeq = 0;
const freshPhone = () => `+84915${String(100000 + (phoneSeq++ % 899999))}`;
const retryAfterOf = (reply: Reply) => {
  const seconds = Number(reply.headers['retry-after']);
  expect(Number.isInteger(seconds) && seconds >= 1).toBe(true);
  return seconds;
};
const portalCall = (path: string, body: unknown) =>
  send(w.world.server.port, 'POST', `${w.host}:${w.world.server.port}`, path, {
    body: JSON.stringify(body),
  });

let deliver: ReturnType<typeof spyDeliver>;
function spyDeliver() {
  return vi.spyOn(w.app.get(PortalCodeDeliverer, { strict: false }), 'deliver');
}
const sentOutcome = (input: {
  tenantId: string;
  channelAccountId: string;
  requestId: string;
}): DeliveryOutcome => ({
  kind: 'result',
  result: sendResultSchema.parse({
    status: 'sent',
    tenantId: input.tenantId,
    channelAccountId: input.channelAccountId,
    externalMessageId: input.requestId,
    externalEventId: null,
    cliMsgId: null,
    sentAt: null,
  }),
});

beforeAll(async () => {
  w = await portalStaffWorld();
  const accounts = await withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{ b: string; c: string }>(sql`
      SELECT (SELECT channel_account_id::text FROM conversations WHERE id = ${w.world.cv.cvB}::uuid) AS b,
             (SELECT channel_account_id::text FROM conversations WHERE id = ${w.world.cv.cvC}::uuid) AS c`);
    return rows[0]!;
  });
  accB = accounts.b;
  await setAccount(accB, "session_state = 'connected', desired_state = 'running'");
}, 120_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await w?.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const setAccount = (id: string, assignments: string) =>
  asOwnerTenant(w.ta, (client) =>
    client.query(`UPDATE channel_accounts SET ${assignments} WHERE id = $1`, [id]),
  );

/** A customer with one phone and a 1-1 (or other) thread on the account of branch B. */
async function fresh(name: string, opts: { thread?: 'user' | 'group'; account?: string } = {}) {
  const customer = await w.makeCustomerWithPhone(freshPhone(), name);
  const conversationId = uuidv7();
  const threadId = `thr-${uuidv7()}`;
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${conversationId}::uuid, ${w.ta}::uuid, ${w.B}::uuid, ${opts.account ?? accB}::uuid,
        ${opts.thread === 'group' ? null : customer.customerId}::uuid, ${opts.thread ?? 'user'},
        ${threadId}, 'open', now(), now())`),
  );
  const body = (extra: Record<string, unknown> = {}) => ({
    purpose: 'register',
    confirmedCustomerId: customer.customerId,
    ...extra,
  });
  const post = (
    key: Parameters<PortalStaffWorld['call']>[0] = 'owner',
    payload: unknown = body(),
    id: string = conversationId,
  ) => w.call(key, 'POST', `/conversations/${id}/portal-code`, payload);
  return { ...customer, conversationId, threadId, body, post };
}
const issueOk = async (c: Awaited<ReturnType<typeof fresh>>) => {
  deliver.mockImplementation(async (input) => sentOutcome(input));
  const reply = await c.post();
  expect(reply.status, reply.text).toBe(201);
  return { reply, issued: portalConversationCodeSchema.parse(json(reply.text)) };
};
const codeRow = (codeId: string) =>
  withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{
      invalidatedAt: Date | null;
      hasEnc: boolean;
      lifetimeS: number;
      source: string;
      issuedBy: string;
      customerId: string;
    }>(sql`SELECT invalidated_at AS "invalidatedAt", code_enc IS NOT NULL AS "hasEnc",
        round(extract(epoch FROM (expires_at - created_at)))::int AS "lifetimeS", source,
        issued_by::text AS "issuedBy", customer_id::text AS "customerId"
      FROM customer_verification_codes WHERE id = ${codeId}::uuid`);
    return rows[0];
  });
const codeCount = (customerId: string) =>
  withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n
      FROM customer_verification_codes WHERE customer_id = ${customerId}::uuid`);
    return rows[0]!.n;
  });
const auditRows = (action: string, codeId: string) =>
  withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{ actorId: string; after: Record<string, unknown> }>(sql`
      SELECT actor_id::text AS "actorId", after FROM audit_logs
      WHERE action = ${action} AND object_id = ${codeId}::uuid`);
    return rows;
  });

describe('POST /conversations/:id/portal-code', () => {
  it('four cases: permissions, other tenant, scope and success', async () => {
    deliver = spyDeliver();
    const c = await fresh('Four cases');
    deliver.mockImplementation(async (input) => sentOutcome(input));

    const noSend = await w.createStaff('Portal conv no send', [
      { permission: 'customer.view', scope: 'all' },
      { permission: 'customer.portal_invite', scope: 'all' },
    ]);
    const noInvite = await w.createStaff('Portal conv no invite', [
      { permission: 'customer.view', scope: 'all' },
      { permission: 'chat.send', scope: 'all' },
      { permission: 'chat.view', scope: 'all' },
    ]);
    for (const staff of [noSend, noInvite]) {
      const reply = await w.callAs(
        staff.actor,
        'POST',
        `/conversations/${c.conversationId}/portal-code`,
        c.body(),
      );
      expect(codeOf(reply), reply.text).toBe('403 PERMISSION_DENIED');
    }

    // another tenant, a malformed id and an unknown conversation are one 404
    expect(codeOf(await c.post('ownerT2'))).toBe('404 NOT_FOUND');
    expect(codeOf(await c.post('owner', c.body(), 'not-a-uuid'))).toBe('404 NOT_FOUND');
    expect(codeOf(await c.post('owner', c.body(), uuidv7()))).toBe('404 NOT_FOUND');
    // a conversation outside the chat.send scope (account of branch C; Manager B)
    const outOfScope = await w.call(
      'mgrB',
      'POST',
      `/conversations/${w.world.cv.cvC}/portal-code`,
      c.body(),
    );
    expect(codeOf(outOfScope)).toBe('404 NOT_FOUND');
    // a customer outside the invite scope (invite limited to branch C, the thread is on branch B)
    const inviteC = await w.createStaff(
      'Portal conv invite C',
      [
        { permission: 'customer.view', scope: 'all' },
        { permission: 'chat.view', scope: 'all' },
        { permission: 'chat.send', scope: 'all' },
        { permission: 'customer.portal_invite', scope: 'branch' },
      ],
      w.C,
    );
    const outsideInvite = await w.callAs(
      inviteC.actor,
      'POST',
      `/conversations/${c.conversationId}/portal-code`,
      c.body(),
    );
    expect(codeOf(outsideInvite)).toBe('404 NOT_FOUND');
    expect(deliver).not.toHaveBeenCalled();
    expect(await codeCount(c.customerId)).toBe(0);

    const ok = await c.post('owner');
    expect(ok.status, ok.text).toBe(201);
    expect(ok.headers['cache-control']).toBe('no-store');
    const issued = portalConversationCodeSchema.parse(json(ok.text));
    expect(issued).toMatchObject({ masked: 'XXXXXX', delivery: 'sent' });
  });

  it('refuses a group thread; the database cannot hold a 1-1 thread without a customer', async () => {
    deliver = spyDeliver();
    const group = await fresh('Group thread', { thread: 'group' });
    const reply = await group.post();
    expect(codeOf(reply), reply.text).toBe('409 PORTAL_CONVERSATION_NOT_ELIGIBLE');
    expect(await codeCount(group.customerId)).toBe(0);
    expect(deliver).not.toHaveBeenCalled();
    // CHECK conversations_customer_matches_thread: (thread_type = 'user') = (customer_id IS NOT NULL).
    // The service's null-customer branch is therefore defence in depth.
    for (const [threadType, customerId] of [
      ['user', null],
      ['group', group.customerId],
    ] as const)
      await expect(
        asOwnerTenant(w.ta, (client) =>
          client.query(
            `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
               thread_type, thread_id, status, status_at, last_message_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'open', now(), now())`,
            [uuidv7(), w.ta, w.B, accB, customerId, threadType, `thr-${uuidv7()}`],
          ),
        ),
      ).rejects.toMatchObject({
        code: '23514',
        constraint: 'conversations_customer_matches_thread',
      });
  });

  it('refuses another customer than the conversation one and sends nothing', async () => {
    deliver = spyDeliver();
    const c = await fresh('Confirm mismatch');
    const other = await fresh('Someone else');
    for (const confirmedCustomerId of [other.customerId, uuidv7()]) {
      const reply = await c.post('owner', c.body({ confirmedCustomerId }));
      expect(codeOf(reply), reply.text).toBe('409 PORTAL_CONFIRM_MISMATCH');
    }
    expect(await codeCount(c.customerId)).toBe(0);
    expect(await codeCount(other.customerId)).toBe(0);
    expect(deliver).not.toHaveBeenCalled();
    // a malformed body is a 400, also before anything is stored
    for (const bad of [
      { purpose: 'register' },
      { ...c.body(), uid: c.threadId },
      { ...c.body(), channelAccountId: accB },
      { ...c.body(), phone: c.phone },
    ])
      expect(codeOf(await c.post('owner', bad))).toBe('400 BAD_REQUEST');
    expect(deliver).not.toHaveBeenCalled();
  });

  it('refuses an account that cannot send now: qr_required, stopped or removed', async () => {
    deliver = spyDeliver();
    const c = await fresh('Channel down');
    const states = ["session_state = 'qr_required'", "desired_state = 'stopped'"];
    try {
      for (const state of states) {
        await setAccount(accB, state);
        const reply = await c.post();
        expect(codeOf(reply), `${state}: ${reply.text}`).toBe('409 PORTAL_CHANNEL_UNAVAILABLE');
        await setAccount(
          accB,
          "session_state = 'connected', desired_state = 'running', lifecycle = 'active', removed_at = NULL",
        );
      }
    } finally {
      await setAccount(
        accB,
        "session_state = 'connected', desired_state = 'running', lifecycle = 'active', removed_at = NULL",
      );
    }
    expect(await codeCount(c.customerId)).toBe(0);

    // `removed` is final (the database refuses removed -> active), so it gets its own account and
    // the file-shared accB stays active for the other cases.
    const gone = uuidv7();
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, created_by)
        VALUES (${gone}::uuid, ${w.ta}::uuid, ${w.B}::uuid, 'zalo_personal',
          ${w.actors.owner.userId}::uuid)`),
    );
    await setAccount(gone, "session_state = 'connected', desired_state = 'running'");
    const onGone = await fresh('Channel removed', { account: gone });
    await setAccount(gone, "lifecycle = 'removed', removed_at = now(), desired_state = 'stopped'");
    const removed = await onGone.post();
    expect(codeOf(removed), removed.text).toBe('409 PORTAL_CHANNEL_UNAVAILABLE');
    expect(await codeCount(onGone.customerId)).toBe(0);
    expect(deliver).not.toHaveBeenCalled();
  });

  it('answers the phone rules of the customer code: none, several, reset without account', async () => {
    deliver = spyDeliver();
    const c = await fresh('Phone rules');
    await asOwnerTenant(w.ta, (client) =>
      client.query("DELETE FROM customer_identities WHERE customer_id = $1 AND kind = 'phone'", [
        c.customerId,
      ]),
    );
    expect(codeOf(await c.post())).toBe('409 PORTAL_CUSTOMER_NO_PHONE');

    const twoId = uuidv7();
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at)
        VALUES (${twoId}::uuid, ${w.ta}::uuid, ${w.B}::uuid, ${accB}::uuid,
          ${w.twoPhones.customerId}::uuid, 'user', ${`thr-${uuidv7()}`}, 'open', now(), now())`),
    );
    const two = (extra: Record<string, unknown> = {}) =>
      w.call('owner', 'POST', `/conversations/${twoId}/portal-code`, {
        purpose: 'register',
        confirmedCustomerId: w.twoPhones.customerId,
        ...extra,
      });
    expect(codeOf(await two())).toBe('409 PORTAL_PHONE_REQUIRED');
    expect(codeOf(await two({ phoneIdentityId: uuidv7() }))).toBe('404 NOT_FOUND');

    const reset = await fresh('Reset without account');
    expect(codeOf(await reset.post('owner', reset.body({ purpose: 'reset' })))).toBe(
      '409 PORTAL_CODE_NOT_APPLICABLE',
    );
    expect(deliver).not.toHaveBeenCalled();
  });

  it('seals {code, uid: thread id} for the account of the conversation, and the code works once', async () => {
    deliver = spyDeliver();
    const c = await fresh('Sealed delivery');
    const before = Date.now();
    const { reply, issued } = await issueOk(c);
    expect(deliver).toHaveBeenCalledTimes(1);
    const [input, timing] = deliver.mock.calls[0]!;
    expect(input).toMatchObject({
      tenantId: w.ta,
      channelAccountId: accB,
      requestId: issued.codeId,
    });
    expect(timing.resultMs).toBeGreaterThan(0);
    const payload = await withTenant(w.ta, async (tx) =>
      (await w.crypto.decrypt(tx, w.ta, zaloVerifyBinding(issued.codeId), input.sealed))
        .reveal()
        .toString('utf8'),
    );
    const sealed = JSON.parse(payload) as { code: string; uid: string };
    expect(sealed.uid).toBe(c.threadId);
    expect(sealed.code).toMatch(/^\d{6}$/);
    expect(Object.keys(sealed).sort()).toEqual(['code', 'uid']);

    const row = await codeRow(issued.codeId);
    expect(row).toMatchObject({
      source: 'counter',
      lifetimeS: 300,
      hasEnc: true,
      invalidatedAt: null,
      issuedBy: w.actors.owner.userId,
      customerId: c.customerId,
    });
    expect(Math.abs(Date.parse(issued.expiresAt) - (before + 300_000))).toBeLessThan(60_000);
    expect(reply.text).not.toContain(sealed.code);

    // the revealed code is the sealed one, verifies once and registers exactly that customer
    const revealed = await w.revealCode('owner', c.customerId, issued.codeId);
    expect(revealed).toBe(sealed.code);
    const verified = await portalCall('/portal/auth/verify', {
      phone: c.phone,
      purpose: 'register',
      code: revealed,
    });
    expect(verified.status, verified.text).toBe(200);
    const again = await portalCall('/portal/auth/verify', {
      phone: c.phone,
      purpose: 'register',
      code: revealed,
    });
    expect(again.status, again.text).toBe(400);
    const registered = await portalCall('/portal/auth/register', {
      ticket: (json(verified.text) as { ticket: string }).ticket,
      fullName: 'Portal Conversation',
      password: 'Register-pass-7x',
      termsVersion: TERMS,
      acceptTerms: true,
    });
    expect(registered.status, registered.text).toBe(204);
    const accounts = await withTenant(w.ta, async (tx) => {
      const { rows } = await tx.execute<{ customerId: string }>(sql`
        SELECT customer_id::text AS "customerId" FROM customer_accounts
        WHERE customer_id = ${c.customerId}::uuid`);
      return rows;
    });
    expect(accounts).toEqual([{ customerId: c.customerId }]);
  });

  it('maps each delivery outcome and invalidates only a definite "not sent"', async () => {
    deliver = spyDeliver();
    const cases: { name: string; outcome: () => Promise<DeliveryOutcome>; delivery: string }[] = [
      {
        name: 'not accepted',
        outcome: async () => ({ kind: 'not_accepted' }),
        delivery: 'not_sent',
      },
      { name: 'no result', outcome: async () => ({ kind: 'no_result' }), delivery: 'unknown' },
      {
        name: 'throw',
        outcome: () => Promise.reject(new Error('redis down')),
        delivery: 'not_sent',
      },
    ];
    for (const item of cases) {
      const c = await fresh(`Outcome ${item.name}`);
      deliver.mockImplementation(item.outcome);
      const reply = await c.post();
      expect(reply.status, reply.text).toBe(201);
      const issued = portalConversationCodeSchema.parse(json(reply.text));
      expect(issued.delivery, item.name).toBe(item.delivery);
      const row = await codeRow(issued.codeId);
      if (item.delivery === 'not_sent') {
        expect(row?.invalidatedAt).not.toBeNull();
        expect(row?.hasEnc).toBe(false);
        // the customer may ask again at once
        deliver.mockImplementation(async (input) => sentOutcome(input));
        const retry = await c.post();
        expect(retry.status, retry.text).toBe(201);
      } else {
        expect(row?.invalidatedAt).toBeNull();
        expect(row?.hasEnc).toBe(true);
      }
      const delivered = await auditRows('portal.code_delivered', issued.codeId);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({
        actorId: w.actors.owner.userId,
        after: { origin: 'conversation', delivery: item.delivery },
      });
    }
  });

  it('audits the issue with its origin and confirming user, and no secret leaves the server', async () => {
    deliver = spyDeliver();
    const c = await fresh('Audit and secrets');
    const { reply, issued } = await issueOk(c);
    const code = await w.revealCode('owner', c.customerId, issued.codeId);
    const sealedArg = deliver.mock.calls[0]![0].sealed;

    const rows = await auditRows('portal.code_issued', issued.codeId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: w.actors.owner.userId,
      after: {
        purpose: 'register',
        source: 'counter',
        customerId: c.customerId,
        origin: 'conversation',
        conversationId: c.conversationId,
        confirmedBy: w.actors.owner.userId,
      },
    });
    expect(await auditRows('portal.code_delivered', issued.codeId)).toHaveLength(1);

    const text = await withTenant(w.ta, async (tx) => {
      const { rows: out } = await tx.execute<Record<string, string>>(sql`SELECT
        (SELECT coalesce(string_agg(a::text, E'\n'), '') FROM audit_logs a) AS audit,
        (SELECT coalesce(string_agg(o.payload::text, E'\n'), '') FROM outbox_events o) AS outbox,
        (SELECT coalesce(string_agg(m::text, E'\n'), '') FROM messages m) AS messages,
        (SELECT coalesce(string_agg(r::text, E'\n'), '') FROM channel_events_raw r) AS raw`);
      return out[0]!;
    });
    assertNoSecrets(
      {
        logs: w.logs.join('\n'),
        reply: reply.text,
        audit: text.audit!,
        outbox: text.outbox!,
        messages: text.messages!,
        raw: text.raw!,
        sealed: sealedArg.toString('latin1'),
      },
      { code, uid: c.threadId, phone: c.phone },
    );
  });

  it('limits the 2nd code within 60 seconds', async () => {
    deliver = spyDeliver();
    const c = await fresh('Resend window');
    await issueOk(c);
    const quick = await c.post();
    expect(codeOf(quick)).toBe('429 TOO_MANY_REQUESTS');
    expect(retryAfterOf(quick)).toBeGreaterThanOrEqual(1);
    expect(retryAfterOf(quick)).toBeLessThanOrEqual(60);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(await codeCount(c.customerId)).toBe(1);
  });

  it('limits the 6th code per customer per hour with a Retry-After beyond the resend window', async () => {
    deliver = spyDeliver();
    const c = await fresh('Hour limit');
    // Four older codes (10 minutes ago, replaced) by another user, so the 60-second window is clear
    // and the owner's per-user counter stays clean; the 5th code is the one issued now.
    for (let i = 0; i < 4; i += 1)
      await seedCounterCode({
        tenantId: w.ta,
        customerId: c.customerId,
        issuedBy: w.actors.saleB.userId,
        ageMinutes: 10,
        invalidated: true,
      });
    await issueOk(c);
    const sixth = await c.post();
    expect(codeOf(sixth)).toBe('429 TOO_MANY_REQUESTS');
    // the hour limit waits far longer than the 60-second resend window
    expect(retryAfterOf(sixth)).toBeGreaterThan(60);
    expect(sixth.text).not.toContain(c.phone);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(await codeCount(c.customerId)).toBe(5);
  });

  it('limits the tenant to 200 counter codes an hour (the 201st is refused)', async () => {
    deliver = spyDeliver();
    const c = await fresh('Tenant limit');
    const { issued } = await issueOk(c);
    // 199 more rows of the last hour, invalidated and owned by another user, so only the tenant
    // counter reaches its limit
    const other = w.actors.saleB.userId;
    await asOwnerTenant(w.ta, (client) =>
      client.query(
        `INSERT INTO customer_verification_codes
          (id, tenant_id, phone_enc, phone_bidx, key_version, purpose, source, issued_by,
           customer_id, code_digest, digest_key_version, expires_at, resend_after, created_at,
           invalidated_at)
         SELECT gen_random_uuid(), tenant_id, phone_enc, phone_bidx, key_version, purpose, source,
           $2::uuid, customer_id, code_digest, digest_key_version, now() + interval '5 minutes',
           now() + interval '1 minute', now(), now()
         FROM customer_verification_codes, generate_series(1, 199) WHERE id = $1::uuid`,
        [issued.codeId, other],
      ),
    );
    // The rows stay: delete_guard refuses DELETE of codes that ended less than 30 days ago.
    const next = await fresh('Tenant limit next');
    deliver.mockClear();
    const reply = await next.post();
    expect(codeOf(reply), reply.text).toBe('429 TOO_MANY_REQUESTS');
    retryAfterOf(reply);
    expect(deliver).not.toHaveBeenCalled();
    expect(await codeCount(next.customerId)).toBe(0);
  });
});
