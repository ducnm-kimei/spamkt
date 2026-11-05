// S2-14c: the send result table (pure) and what it does to a `queued` row as spa_app under RLS
// (CLAUDE.md invariants 4, 6, 7): only a `queued` row changes, every real change writes exactly one
// message.status_changed (ids and codes only), a repeated call writes none, a retry stays queued.
import { type SendErrorCode, sendErrorCodeSchema, sendResultSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, users } from '../../src/db/schema/index.js';
import type { LockedAccount } from '../../src/modules/channel/inbound/ingest.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import {
  applySendDecision,
  decideSendOutcome,
  markSendFailed,
  retryDelayMs,
  SEND_RETRY_WINDOW_MS,
  type SendDecision,
  type SendOutcome,
  type SendTarget,
} from '../../src/modules/chat/send/send-result.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const scope = { tenantId: uuidv7(), channelAccountId: uuidv7(), externalMessageId: uuidv7() };
const failed = (error: SendErrorCode, retryable = true): SendOutcome => ({
  kind: 'result',
  result: sendResultSchema.parse({ status: 'failed', ...scope, error, retryable }),
});
const sentResult = sendResultSchema.parse({
  status: 'sent',
  ...scope,
  externalEventId: '1001',
  cliMsgId: '2002',
  sentAt: '2026-11-05T03:00:00.000Z',
});

describe('decideSendOutcome', () => {
  const NOW = Date.parse('2026-11-06T03:00:00.000Z');
  const windows = { inside: NOW, past: NOW - SEND_RETRY_WINDOW_MS + 1_000 } as const;
  const RETRYABLE = new Set(['temporary', 'not_connected', 'rate_limited']);
  const DELAY: Record<number, number> = { 1: 30_000, 4: 240_000 };
  /** The expected decision, from the task table. */
  function expected(code: string | 'not_accepted', attempts: number, w: keyof typeof windows) {
    const retryCode = code === 'not_accepted' ? 'not_connected' : code;
    if (code === 'unknown') return { action: 'unknown' };
    if (!RETRYABLE.has(retryCode)) return { action: 'failed', code };
    if (attempts < 5 && w === 'inside')
      return { action: 'retry', code: retryCode, delayMs: DELAY[attempts] };
    return { action: 'failed', code: retryCode };
  }
  const codes = sendErrorCodeSchema.options;
  const cases = [...codes, 'not_accepted' as const].flatMap((code) =>
    [1, 4, 5, 10].flatMap((attempts) =>
      (['inside', 'past'] as const).map((w) => [code, attempts, w] as const),
    ),
  );

  it.each(cases)('%s after %i attempt(s), %s the window', (code, attempts, w) => {
    const outcome: SendOutcome = code === 'not_accepted' ? { kind: 'not_accepted' } : failed(code);
    const ctx = { attemptsMade: attempts, addedAt: windows[w], now: NOW };
    expect(decideSendOutcome(outcome, ctx)).toEqual(expected(code, attempts, w));
  });

  it.each([1, 4, 5, 10])('sent and no_result do not depend on attempt %i', (attempts) => {
    for (const addedAt of Object.values(windows)) {
      const ctx = { attemptsMade: attempts, addedAt, now: NOW };
      expect(decideSendOutcome({ kind: 'result', result: sentResult }, ctx)).toEqual({
        action: 'sent',
        result: sentResult,
      });
      expect(decideSendOutcome({ kind: 'no_result' }, ctx)).toEqual({ action: 'unknown' });
    }
  });

  it('a retryable code the gateway marked not retryable fails', () => {
    const ctx = { attemptsMade: 1, addedAt: NOW, now: NOW };
    expect(decideSendOutcome(failed('temporary', false), ctx)).toEqual({
      action: 'failed',
      code: 'temporary',
    });
  });

  it.each([
    [1, 30_000],
    [2, 60_000],
    [3, 120_000],
    [4, 240_000],
    [5, 300_000],
    [10, 300_000],
  ])('backoff after %i attempt(s) is %i ms', (attempts, delay) => {
    expect(retryDelayMs(attempts)).toBe(delay);
  });
});

describe('applySendDecision (spa_app, RLS)', () => {
  let tenantId: string;
  let account: LockedAccount;
  let conversationId: string;
  let userId: string;

  beforeAll(async () => {
    tenantId = await createTestTenant(`Send result ${uuidv7()}`);
    const branchId = uuidv7();
    userId = uuidv7();
    await withTenant(tenantId, async (tx) => {
      await tx.insert(branches).values({ id: branchId, tenantId, name: `Branch ${branchId}` });
      await tx.insert(users).values({
        id: userId,
        tenantId,
        fullName: `Owner ${userId}`,
        email: `${userId}@example.vn`,
      });
      const made = await createChannelAccount(
        tx,
        { tenantId, branchId, createdBy: userId, kind: 'zalo_personal' },
        1,
      );
      if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
      const { rows } = await tx.execute<LockedAccount>(sql`SELECT id, tenant_id AS "tenantId",
        branch_id AS "branchId", kind, lifecycle, session_state AS "sessionState",
        status_changed_at AS "statusChangedAt", self_uid AS "selfUid"
        FROM channel_accounts WHERE id = ${made.id}`);
      account = rows[0]!;
      const customerId = uuidv7();
      conversationId = uuidv7();
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source)
        VALUES (${customerId}, ${tenantId}, ${branchId}, 'zalo')`);
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at)
        VALUES (${conversationId}, ${tenantId}, ${branchId}, ${made.id}, ${customerId}, 'user',
          ${`thr-${uuidv7()}`}, 'new', now(), now())`);
    });
  });

  /** A staff message in `status` with its idempotency key; its SendTarget and external id. */
  async function message(status = 'queued') {
    const id = uuidv7();
    const externalMessageId = uuidv7();
    const sentAt = new Date().toISOString();
    await withTenant(tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
          channel_account_id, direction, origin, msg_type, content_kind, text, external_message_id,
          send_status, sent_by_user_id, received_at)
        VALUES (${id}, current_setting('app.tenant_id')::uuid, ${sentAt}, ${conversationId},
          ${account.id}, 'outbound', 'staff', 'webchat', 'text', ${`text-${uuidv7()}`},
          ${externalMessageId}, ${status}, ${userId}, ${sentAt})`);
      await tx.execute(sql`INSERT INTO message_keys (id, tenant_id, channel_account_id, kind,
          conversation_id, key, message_id, message_sent_at)
        VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${account.id},
          'external_message_id', NULL, ${externalMessageId}, ${id}, ${sentAt})`);
    });
    const target: SendTarget = { id, sentAt, conversationId };
    return { target, externalMessageId, sentAt };
  }
  const row = (id: string) =>
    withTenant(tenantId, async (tx) => {
      const { rows } = await tx.execute<{ status: string; error: string | null }>(
        sql`SELECT send_status AS status, send_error AS error FROM messages WHERE id = ${id}`,
      );
      return rows[0];
    });
  const statusEvents = (id: string) =>
    withTenant(tenantId, async (tx) => {
      const { rows } = await tx.execute<{ payload: Record<string, unknown> }>(sql`SELECT payload
        FROM outbox_events WHERE event_type = 'message.status_changed'
          AND payload->>'messageId' = ${id} ORDER BY id`);
      return rows.map((r) => r.payload);
    });
  const apply = (target: SendTarget, decision: SendDecision) =>
    withTenant(tenantId, (tx: Tx) => applySendDecision(tx, target, account, decision));

  it.each([
    [{ action: 'failed', code: 'blocked' } as const, 'failed', 'blocked'],
    [{ action: 'unknown' } as const, 'unknown', 'unknown'],
  ])('%j changes only a queued row and writes one event', async (decision, status, error) => {
    const { target, sentAt } = await message();
    await apply(target, decision);
    expect(await row(target.id)).toEqual({ status, error });
    const events = await statusEvents(target.id);
    expect(events).toEqual([{ conversationId, messageId: target.id, sentAt, status, error }]);
    await apply(target, decision); // a re-delivery: nothing changes, no event
    await apply(target, { action: 'failed', code: 'temporary' });
    expect(await row(target.id)).toEqual({ status, error });
    expect(await statusEvents(target.id)).toHaveLength(1);
    for (const final of ['sent', 'failed']) {
      const other = await message(final);
      await apply(other.target, decision);
      expect((await row(other.target.id))?.status).toBe(final);
      expect(await statusEvents(other.target.id)).toEqual([]);
    }
  });

  it('retry keeps the row queued with the last code and writes no event', async () => {
    const { target } = await message();
    await apply(target, { action: 'retry', code: 'temporary', delayMs: 30_000 });
    expect(await row(target.id)).toEqual({ status: 'queued', error: 'temporary' });
    expect(await statusEvents(target.id)).toEqual([]);
  });

  it('markSendFailed records channel_removed once', async () => {
    const { target } = await message();
    await withTenant(tenantId, (tx) => markSendFailed(tx, target, 'channel_removed'));
    await withTenant(tenantId, (tx) => markSendFailed(tx, target, 'channel_removed'));
    expect(await row(target.id)).toEqual({ status: 'failed', error: 'channel_removed' });
    expect(await statusEvents(target.id)).toMatchObject([
      { status: 'failed', error: 'channel_removed' },
    ]);
  });

  it('sent goes through the echo merge, clears the in-flight code, writes one event', async () => {
    const { target, externalMessageId, sentAt } = await message();
    await withTenant(tenantId, (tx) =>
      tx.execute(sql`UPDATE messages SET send_error = 'unknown', send_attempts = 1
        WHERE id = ${target.id}`),
    ); // what the processor's claim leaves while the attempt is out
    const result = sendResultSchema.parse({
      status: 'sent',
      tenantId,
      channelAccountId: account.id,
      externalMessageId,
      externalEventId: `z-${uuidv7()}`,
      cliMsgId: `c-${uuidv7()}`,
      sentAt,
    });
    if (result.status !== 'sent') throw new Error('EXPECTED_SENT');
    await apply(target, { action: 'sent', result });
    await apply(target, { action: 'sent', result });
    expect(await row(target.id)).toEqual({ status: 'sent', error: null });
    expect(await statusEvents(target.id)).toEqual([
      { conversationId, messageId: target.id, sentAt, status: 'sent', error: null },
    ]);
  });
});
