// S6-08d: campaign recipients, history and recipient counts over real HTTP: names, phones and
// conversation ids only inside the caller's customer/chat scope, phone always masked; scope, tenant.
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codeOf, json } from '../support/session-http.js';
import { type Key, transitionWorld } from './campaign-transitions.fixture.js';

type Item = Record<string, unknown> & { id: string; status: string; shortId: string };
type Page = { items: Item[]; nextCursor: string | null };
let w: Awaited<ReturnType<typeof transitionWorld>>;
let cA: string;
let acc = '';
beforeAll(async () => {
  w = await transitionWorld();
  cA = (await w.create('ma')).id;
  const [row] = (
    await w.exec(`SELECT channel_account_id::text AS a FROM campaigns WHERE id = $1`, [cA])
  ).rows as { a: string }[];
  acc = row!.a;
  const rows: [string, string | null, string][] = [
    ['pending', null, 'NULL, NULL, NULL, NULL'],
    ['queued', null, 'now(), NULL, NULL, NULL'],
    ['sent', null, 'now(), now(), gen_random_uuid(), now()'],
    ['skipped', 'opted_out', 'NULL, now(), NULL, NULL'],
    ['failed', 'not_connected', 'now(), now(), NULL, NULL'],
  ];
  for (const [i, [status, reason, times]] of rows.entries()) {
    const [customer, conversation] = [uuidv7(), uuidv7()];
    await w.exec(
      `INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name)
       VALUES ($1, $2, $3, 'manual', $4)`,
      [customer, w.tenant, w.A, `Khach nhan ${i}`],
    );
    await w.exec(
      `INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value, value_bidx)
       VALUES ($1, $2, $3, 'phone', $4, decode(md5($5) || md5($4), 'hex'))`,
      [uuidv7(), w.tenant, customer, `+8491234${i}123`, `bidx-${customer}`],
    );
    await w.exec(
      `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
         thread_type, thread_id, status, status_at, last_message_at)
       VALUES ($1, $2, $3, $4, $5, 'user', $6, 'open', now(), now())`,
      [conversation, w.tenant, w.A, acc, customer, `thr-${uuidv7()}`],
    );
    await w.exec(
      `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
         conversation_id, status, reason_code, queued_at, decided_at, message_id, message_sent_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${times})`,
      [uuidv7(), w.tenant, cA, acc, customer, conversation, status, reason],
    );
  }
}, 60_000);
afterAll(async () => {
  await w?.close();
});

const get = (key: Key, url: string) => w.call(key, 'GET', url);
const page = async (key: Key, url: string) => {
  const r = await get(key, url);
  expect(r.status, r.text).toBe(200);
  return json(r.text) as unknown as Page;
};

describe('GET /campaigns/:id/recipients (S6-08d)', () => {
  it('shows names, masked phones and conversations to the owner', async () => {
    const p = await page('owner', `/campaigns/${cA}/recipients`);
    expect(p.items).toHaveLength(5);
    expect(p.nextCursor).toBeNull();
    expect(new Set(p.items.map((i) => i.status))).toEqual(
      new Set(['pending', 'queued', 'sent', 'failed', 'skipped']),
    );
    for (const item of p.items) {
      expect(item.name).toMatch(/^Khach nhan \d$/);
      expect(item.phone).toMatch(/^09xx xxx 123$/);
      expect(item.conversationId).toEqual(expect.any(String));
      expect(item.shortId).toBe((item.customerId as string).slice(0, 4));
    }
    expect(JSON.stringify(p)).not.toContain('+849');
    const skipped = p.items.find((i) => i.status === 'skipped')!;
    expect(skipped.reasonCode).toBe('opted_out');
    expect(skipped.decidedAt).toEqual(expect.any(String));
  });

  it('hides names, phones and conversations outside customer.view and chat.view', async () => {
    const p = await page('mc', `/campaigns/${cA}/recipients`);
    expect(p.items).toHaveLength(5);
    for (const item of p.items) {
      expect(item.name).toBeNull();
      expect(item.phone).toBeNull();
      expect(item.conversationId).toBeNull();
      expect(item.shortId).toHaveLength(4);
    }
  });

  it('filters by status and reason and pages by cursor', async () => {
    const p = await page('owner', `/campaigns/${cA}/recipients?status=skipped&reason=opted_out`);
    expect(p.items.map((i) => i.reasonCode)).toEqual(['opted_out']);
    expect((await page('owner', `/campaigns/${cA}/recipients?reason=nope`)).items).toEqual([]);
    const first = await page('owner', `/campaigns/${cA}/recipients?limit=2`);
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await page(
      'owner',
      `/campaigns/${cA}/recipients?limit=3&cursor=${first.nextCursor}`,
    );
    expect(second.items).toHaveLength(3);
    expect(new Set([...first.items, ...second.items].map((i) => i.id)).size).toBe(5);
  });

  it('refuses a bad query, a missing grant, another scope and another tenant', async () => {
    expect(codeOf(await get('owner', `/campaigns/${cA}/recipients?reason=Opted-Out`))).toBe(
      '400 BAD_REQUEST',
    );
    expect(codeOf(await get('owner', `/campaigns/${cA}/recipients?status=done`))).toBe(
      '400 BAD_REQUEST',
    );
    expect(codeOf(await get('owner', `/campaigns/${cA}/recipients?cursor=zz`))).toBe(
      '400 BAD_REQUEST',
    );
    expect(codeOf(await get('owner', `/campaigns/${cA}/recipients?x=1`))).toBe('400 BAD_REQUEST');
    expect(codeOf(await get('sa', `/campaigns/${cA}/recipients`))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await get('sa', `/campaigns/${cA}/history`))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await get('mb', `/campaigns/${cA}/recipients`))).toBe('404 NOT_FOUND');
    expect(codeOf(await get('mb', `/campaigns/${cA}/history`))).toBe('404 NOT_FOUND');
    expect(codeOf(await get('owner', `/campaigns/${uuidv7()}/recipients`))).toBe('404 NOT_FOUND');
    expect(codeOf(await get('owner', '/campaigns/not-a-uuid/recipients'))).toBe('404 NOT_FOUND');
    const foreign = await w.create('foreign');
    expect(codeOf(await get('owner', `/campaigns/${foreign.id}/recipients`))).toBe('404 NOT_FOUND');
    expect(codeOf(await get('owner', `/campaigns/${foreign.id}/history`))).toBe('404 NOT_FOUND');
  });
});

describe('recipientCounts (S6-08d)', () => {
  it('counts each status on detail and list', async () => {
    const counts = { pending: 1, queued: 1, sent: 1, failed: 1, skipped: 1 };
    const r = await get('owner', `/campaigns/${cA}`);
    expect(r.status, r.text).toBe(200);
    expect(json(r.text).recipientCounts).toEqual(counts);
    const list = json((await get('owner', '/campaigns?limit=50')).text) as unknown as Page;
    expect(list.items.find((i) => i.id === cA)?.recipientCounts).toEqual(counts);
    const fresh = await w.create('ma');
    expect(fresh.recipientCounts).toEqual({
      pending: 0,
      queued: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
    });
  });
});

describe('GET /campaigns/:id/history (S6-08d)', () => {
  it('lists transitions in order without the rejection reason', async () => {
    const c = await w.create('ma');
    expect((await w.call('ma', 'POST', `/campaigns/${c.id}/submit`, { version: 1 })).status).toBe(
      200,
    );
    const rej = await w.call('owner', 'POST', `/campaigns/${c.id}/reject`, {
      version: 2,
      reason: 'Ly do bi mat 7781',
    });
    expect(rej.status, rej.text).toBe(200);
    const r = await get('mc', `/campaigns/${c.id}/history`);
    expect(r.status, r.text).toBe(200);
    expect(r.text).not.toContain('7781');
    const rows = (json(r.text) as { items: Record<string, unknown>[] }).items;
    expect(rows.map((h) => [h.fromStatus, h.toStatus])).toEqual([
      [null, 'draft'],
      ['draft', 'pending_approval'],
      ['pending_approval', 'rejected'],
    ]);
    for (const h of rows)
      expect(Object.keys(h).sort()).toEqual(
        ['actorUserId', 'createdAt', 'fromStatus', 'reasonCode', 'toStatus'].sort(),
      );
    expect(rows[0]!.actorUserId).toBe(w.actors.ma.userId);
    expect(codeOf(await get('sa', `/campaigns/${c.id}/history`))).toBe('403 PERMISSION_DENIED');
  });
});
