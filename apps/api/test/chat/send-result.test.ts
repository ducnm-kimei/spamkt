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
  retryWindowMs,
  type SendDecision,
  type SendOutcome,
  type SendTarget,
} from '../../src/modules/chat/send/send-result.js';
import { setSendStatus } from '../../src/modules/chat/inbound/message.repository.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const scope = { tenantId: uuidv7(), channelAccountId: uuidv7(), externalMessageId: uuidv7() };
const failed = (error: SendErrorCode, retryable = true, sdkCode?: number): SendOutcome => ({
  kind: 'result',
  result: sendResultSchema.parse({ status: 'failed', ...scope, error, retryable, sdkCode }),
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

  it('a campaign message is retried inside its longer window', () => {
    const ctx = { attemptsMade: 1, addedAt: NOW - 40 * 60_000, now: NOW };
    const outcome = failed('temporary');
    expect(decideSendOutcome(outcome, ctx)).toMatchObject({ action: 'failed' });
    const windowMs = retryWindowMs('campaign');
    expect(decideSendOutcome(outcome, { ...ctx, windowMs })).toMatchObject({ action: 'retry' });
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

  // S35-02: the SDK's numeric code rides along and changes no decision.
  it.each([216, -3])('carries the SDK code %i of a failed attempt', (sdkCode) => {
    const ctx = { attemptsMade: 1, addedAt: NOW, now: NOW };
    const late = { ...ctx, attemptsMade: 5 };
    const decide = (error: SendErrorCode, at = ctx) =>
      decideSendOutcome(failed(error, true, sdkCode), at);
    expect(decide('unknown')).toEqual({ action: 'unknown', sdkCode });
    expect(decide('blocked')).toEqual({ action: 'failed', code: 'blocked', sdkCode });
    expect(decide('temporary')).toEqual({
      action: 'retry',
      code: 'temporary',
      delayMs: 30_000,
      sdkCode,
    });
    expect(decide('temporary', late)).toEqual({ action: 'failed', code: 'temporary', sdkCode });
  });

  it.each([
    ['unknown without a code', failed('unknown')],
    ['blocked without a code', failed('blocked')],
    ['temporary without a code', failed('temporary')],
    ['no_result', { kind: 'no_result' }],
    ['not_accepted', { kind: 'not_accepted' }],
  ] as [string, SendOutcome][])('%s: the decision has no sdkCode key', (_name, outcome) => {
    const ctx = { attemptsMade: 1, addedAt: NOW, now: NOW };
    expect(decideSendOutcome(outcome, ctx)).not.toHaveProperty('sdkCode');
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
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
        VALUES (${customerId}, ${tenantId}, 'zalo')`);
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at)
        VALUES (${conversationId}, ${tenantId}, ${branchId}, ${made.id}, ${customerId}, 'user',
          ${`thr-${uuidv7()}`}, 'new', now(), now())`);
    });
  });

  /** A staff message in `status` with its idempotency key; its SendTarget and external id. */
  async function message(status = 'queued', origin: 'staff' | 'campaign' = 'staff') {
    const id = uuidv7();
    const externalMessageId = uuidv7();
    const sentAt = new Date().toISOString();
    await withTenant(tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
          channel_account_id, direction, origin, msg_type, content_kind, text, external_message_id,
          send_status, sent_by_user_id, received_at)
        VALUES (${id}, current_setting('app.tenant_id')::uuid, ${sentAt}, ${conversationId},
          ${account.id}, 'outbound', ${origin}, 'webchat', 'text', ${`text-${uuidv7()}`},
          ${externalMessageId}, ${status}, ${origin === 'staff' ? userId : null}, ${sentAt})`);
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
  const sdkCodeOf = (id: string) =>
    withTenant(tenantId, async (tx) => {
      const { rows } = await tx.execute<{ code: number | null }>(
        sql`SELECT send_sdk_code AS code FROM messages WHERE id = ${id}`,
      );
      return rows[0]!.code;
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

  it.each([
    [{ action: 'failed', code: 'blocked', sdkCode: -3 } as const, 'failed', 'blocked', -3],
    [{ action: 'unknown', sdkCode: 216 } as const, 'unknown', 'unknown', 216],
  ])('%j stores the SDK code on the row only', async (decision, status, error, code) => {
    const { target, sentAt } = await message();
    await apply(target, decision);
    expect(await row(target.id)).toEqual({ status, error });
    expect(await sdkCodeOf(target.id)).toBe(code);
    // The event's exact keys: neither sdkCode nor send_sdk_code.
    expect(await statusEvents(target.id)).toEqual([
      { conversationId, messageId: target.id, sentAt, status, error },
    ]);
    // Re-delivered decisions on a row that is no longer queued: nothing changes.
    await apply(target, { action: 'failed', code: 'temporary', sdkCode: 999 });
    await apply(target, { action: 'unknown', sdkCode: 999 });
    await apply(target, { action: 'retry', code: 'temporary', delayMs: 30_000, sdkCode: 999 });
    expect(await row(target.id)).toEqual({ status, error });
    expect(await sdkCodeOf(target.id)).toBe(code);
    expect(await statusEvents(target.id)).toHaveLength(1);
  });

  it('a retry stores its own SDK code or none; an expired job keeps the last one', async () => {
    const { target } = await message();
    const retry = { action: 'retry', code: 'temporary', delayMs: 30_000 } as const;
    await apply(target, { ...retry, sdkCode: 216 });
    expect(await sdkCodeOf(target.id)).toBe(216);
    await apply(target, retry);
    expect(await sdkCodeOf(target.id)).toBeNull();
    await apply(target, { ...retry, sdkCode: -3 });
    await withTenant(tenantId, (tx) => markSendFailed(tx, target, 'temporary'));
    expect(await row(target.id)).toEqual({ status: 'failed', error: 'temporary' });
    expect(await sdkCodeOf(target.id)).toBe(-3);
  });

  it('an echo that lifts unknown to sent clears the SDK code', async () => {
    const { target, sentAt } = await message();
    await apply(target, { action: 'unknown', sdkCode: 216 });
    await withTenant(tenantId, (tx) => setSendStatus(tx, { id: target.id, sentAt }, 'sent'));
    expect(await row(target.id)).toEqual({ status: 'sent', error: null });
    expect(await sdkCodeOf(target.id)).toBeNull();
  });

  it('an undelivered campaign message loses its preview; a late echo puts it back', async () => {
    const { target, externalMessageId, sentAt } = await message('queued', 'campaign');
    await withTenant(tenantId, async (tx) => {
      await tx.execute(sql`UPDATE conversations SET last_message_id = ${target.id},
        last_message_preview = 'promo', last_message_at = ${sentAt} WHERE id = ${conversationId}`);
    });
    const preview = () =>
      withTenant(tenantId, async (tx) => {
        const { rows } = await tx.execute<{ preview: string | null }>(sql`SELECT
          last_message_preview AS preview FROM conversations WHERE id = ${conversationId}`);
        return rows[0]!.preview;
      });
    await apply(target, { action: 'unknown' });
    expect(await preview()).toBeNull();
    await apply(target, {
      action: 'sent',
      result: {
        status: 'sent',
        tenantId,
        channelAccountId: account.id,
        externalMessageId,
        externalEventId: `z-${uuidv7()}`,
        cliMsgId: null,
        sentAt,
      },
    });
    expect(await preview()).toMatch(/^text-/);
  });

  it("another tenant's context neither reads nor writes the SDK code", async () => {
    const { target } = await message();
    await apply(target, { action: 'unknown', sdkCode: 216 });
    const other = await createTestTenant(`Send result other ${uuidv7()}`);
    const [read, written] = await withTenant(other, async (tx) => [
      await tx.execute(sql`SELECT send_sdk_code FROM messages WHERE id = ${target.id}`),
      await tx.execute(sql`UPDATE messages SET send_sdk_code = 1 WHERE id = ${target.id}`),
    ]);
    expect(read!.rows).toEqual([]);
    expect(written!.rowCount).toBe(0);
    expect(await sdkCodeOf(target.id)).toBe(216);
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
