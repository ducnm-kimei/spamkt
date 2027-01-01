// S3-11d: real spa_app, RLS and merge locks; synthetic clinical metadata only.
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { type Scope } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, expect, it } from 'vitest';
import {
  branches,
  users,
  customers,
  customerIdentities,
  conversations,
} from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { mergeAssignees } from '../../src/modules/chat/assignees/assignee-writes.js';
import { type CustomerAccess } from '../../src/modules/customer/customer-scope.js';
import {
  CUSTOMER_LINKS,
  applyMerge,
  customerLineage,
  hasPhoneClaimBetween,
  lockMergePair,
  mergeBranchIds,
} from '../../src/modules/customer/customer-merge.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { insertSession } from '../../src/modules/portal/auth/customer-session.repository.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const all: Scope = { all: true, branchIds: [], assigned: false, own: false };
const access = (userId: string, view = all): CustomerAccess => ({ userId, view, phone: undefined });
afterAll(closeDatabase);

async function fixture() {
  const tenantId = await createTestTenant('Merge core');
  const [b, c, u1, u2, k, m, child, third, account1, account2, tag1, tag2] = Array.from(
    { length: 12 },
    () => uuidv7(),
  ) as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  await withTenant(tenantId, async (tx) => {
    for (const id of [b, c])
      await tx.insert(branches).values({ id, tenantId, name: `Branch ${id}` });
    for (const id of [u1, u2])
      await tx
        .insert(users)
        .values({ id, tenantId, fullName: 'User', email: `${id}@example.test` });
    for (const id of [k, m, child, third])
      await tx.insert(customers).values({ id, tenantId, source: 'manual' });
    for (const [id, branchId] of [
      [account1, c],
      [account2, b],
    ] as const) {
      expect(
        await createChannelAccount(
          tx,
          { id, tenantId, branchId, kind: 'zalo_personal', createdBy: u1 },
          1,
        ),
      ).toEqual({ ok: true, id });
    }
    for (const [customerId, channelAccountId] of [
      [m, account1],
      [k, account2],
    ] as const)
      await tx.insert(customerIdentities).values({
        tenantId,
        customerId,
        channelAccountId,
        kind: 'zalo_uid',
        value: 'same-synthetic-uid',
      });
    const mergedConversationId = uuidv7();
    await tx.insert(conversations).values({
      id: mergedConversationId,
      tenantId,
      customerId: m,
      channelAccountId: account1,
      branchId: c,
      threadType: 'user',
      threadId: 'synthetic-thread',
      statusAt: new Date(),
      lastMessageAt: new Date(),
    });
    await tx.execute(sql`INSERT INTO customer_identities (id,tenant_id,customer_id,kind,value,value_bidx)
      VALUES (${uuidv7()},${tenantId},${m},'phone','+84900000001',decode(repeat('aa',32),'hex'))`);
    await tx.execute(sql`INSERT INTO customer_phone_claims (tenant_id,customer_id,value_bidx,created_by)
      VALUES (${tenantId},${m},decode(repeat('bb',32),'hex'),${u1})`);
    // S11-02a: m's customer app account (synthetic ciphertext and blind index).
    await tx.execute(sql`INSERT INTO customer_accounts (id,tenant_id,phone_enc,phone_bidx,key_version,
        phone_verified_at,customer_id,terms_accepted_at,terms_version)
      VALUES (${uuidv7()},${tenantId},decode(repeat('01',33),'hex'),decode(repeat('cc',32),'hex'),1,
        now(),${m},now(),'v1')`);
    // Direct SQL is fixture-only; runtime writes remain in assignee-writes.ts.
    await tx.execute(sql`INSERT INTO customer_assignees (tenant_id,customer_id,user_id,kind,assigned_by)
      VALUES (${tenantId},${m},${u1},'sale',${u1}),(${tenantId},${m},${u2},'technician',${u1}),(${tenantId},${k},${u2},'doctor',${u1})`);
    for (const [id, name] of [
      [tag1, 'One'],
      [tag2, 'Two'],
    ] as const)
      await tx.execute(
        sql`INSERT INTO customer_tag_defs (id,tenant_id,name,color) VALUES (${id},${tenantId},${name},'rose')`,
      );
    await tx.execute(sql`INSERT INTO customer_tags (tenant_id,customer_id,tag_id,created_by)
      VALUES (${tenantId},${m},${tag1},${u1}),(${tenantId},${m},${tag2},${u1}),(${tenantId},${k},${tag1},${u1})`);
    const serviceId = uuidv7();
    await tx.execute(sql`INSERT INTO services (id,tenant_id,name,duration_minutes)
      VALUES (${serviceId},${tenantId},'Synthetic service',30)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id,branch_id,service_id)
      VALUES (${tenantId},${b},${serviceId})`);
    const segmentId = uuidv7();
    const campaignId = uuidv7();
    await tx.execute(sql`INSERT INTO segments (id,tenant_id,name,filter,filter_version,created_by)
      VALUES (${segmentId},${tenantId},'Synthetic segment','{}'::jsonb,1,${u1})`);
    await tx.execute(sql`INSERT INTO campaigns
      (id,tenant_id,branch_id,channel_account_id,name,segment_id,template,created_by)
      VALUES (${campaignId},${tenantId},${b},${account2},'Synthetic campaign',${segmentId},
        'Synthetic template',${u1})`);
    const enrollmentCampaignId = uuidv7();
    await tx.execute(sql`INSERT INTO campaigns
      (id,tenant_id,branch_id,channel_account_id,name,kind,trigger,steps,created_by)
      VALUES (${enrollmentCampaignId},${tenantId},${b},${account2},'Synthetic continuous campaign',
        'event','{"type":"new_customer"}','[{"delayDays":0,"template":"Synthetic template"}]',${u1})`);
    const envelope = Buffer.alloc(40, 0xab);
    // Portal holds need an active performer at branch b (appointment_holds_performer_fk).
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id,branch_id,user_id)
      VALUES (${tenantId},${b},${u1}) ON CONFLICT DO NOTHING`);
    for (const id of [k, m, child]) {
      // S12-01a: one open portal hold per customer (lineage table, open_customer_key is per customer).
      await tx.execute(sql`INSERT INTO appointment_holds
        (id,tenant_id,kind,customer_id,branch_id,performer_user_id,starts_at,ends_at,blocked_until,expires_at)
        VALUES (${uuidv7()},${tenantId},'portal',${id},${b},${u1},now(),now() + interval '30 minutes',
          now() + interval '30 minutes',now() + interval '10 minutes')`);
      await tx.execute(sql`INSERT INTO customer_verification_codes
        (id,tenant_id,phone_enc,phone_bidx,key_version,purpose,source,issued_by,customer_id,
         code_digest,digest_key_version,expires_at,resend_after)
        VALUES (${uuidv7()},${tenantId},${envelope},${randomBytes(32)},1,'register','counter',
          ${u1},${id},${randomBytes(32)},1,now()+interval '10 minutes',now())`);
      // Reuse m's existing conversation so its move count remains independently asserted.
      const conversationId = id === m ? mergedConversationId : uuidv7();
      if (id !== m)
        await tx.insert(conversations).values({
          id: conversationId,
          tenantId,
          customerId: id,
          channelAccountId: account2,
          branchId: b,
          threadType: 'user',
          threadId: `synthetic-booking-${id}`,
          statusAt: new Date(),
          lastMessageAt: new Date(),
        });
      // Cancelled staff appointments need no performer; the branch-service FK still applies.
      const appointmentId = uuidv7();
      await tx.execute(sql`INSERT INTO appointments
        (id,tenant_id,customer_id,branch_id,service_id,starts_at,ends_at,blocked_until,status,source,created_by)
        VALUES (${appointmentId},${tenantId},${id},${b},${serviceId},now(),
          now() + interval '30 minutes',now() + interval '30 minutes','cancelled','staff',${u1})`);
      await tx.execute(sql`INSERT INTO booking_links
        (id,tenant_id,customer_id,branch_id,conversation_id,purpose,appointment_id,token_digest,expires_at,created_by)
        VALUES (${uuidv7()},${tenantId},${id},${id === m ? c : b},${conversationId},
          'booking',NULL,${randomBytes(32)},now() + interval '1 day',${u1})`);
      await tx.execute(sql`INSERT INTO campaign_recipients
        (id,tenant_id,campaign_id,channel_account_id,customer_id,status,reason_code,decided_at)
        VALUES (${uuidv7()},${tenantId},${campaignId},${account2},${id},'skipped','merged',now())`);
      await tx.execute(sql`INSERT INTO campaign_enrollments
        (id,tenant_id,campaign_id,customer_id,source_key,trigger_type,anchor_at)
        VALUES (${uuidv7()},${tenantId},${enrollmentCampaignId},${id},'customer','new_customer',now())`);
      await tx.execute(
        sql`INSERT INTO customer_orders (id,tenant_id,customer_id,branch_id,created_by) VALUES (${uuidv7()},${tenantId},${id},${b},${u1})`,
      );
      await tx.execute(
        sql`INSERT INTO customer_payments (id,tenant_id,customer_id,branch_id,amount_vnd,method,kind,actor_user_id) VALUES (${uuidv7()},${tenantId},${id},${b},1000,'cash','payment',${u1})`,
      );
      await tx.execute(
        sql`INSERT INTO customer_packages (id,tenant_id,customer_id,title,created_by) VALUES (${uuidv7()},${tenantId},${id},'Synthetic package',${u1})`,
      );
      await tx.execute(
        sql`INSERT INTO customer_notes (id,tenant_id,customer_id,author_user_id,body) VALUES (${uuidv7()},${tenantId},${id},${u1},'Synthetic note')`,
      );
      await tx.execute(
        sql`INSERT INTO customer_assignee_events (id,tenant_id,customer_id,user_id,kind,action,source) VALUES (${uuidv7()},${tenantId},${id},${u1},'sale','assigned','system')`,
      );
      await tx.execute(
        sql`INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by) VALUES (${uuidv7()},${tenantId},${id},${b},'clinical_data','granted','v1','staff_attested',${u1})`,
      );
      await tx.execute(
        sql`INSERT INTO opt_outs (tenant_id,customer_id,status,source,changed_by,changed_at) VALUES (${tenantId},${id},'opted_out','staff',${u1},now())`,
      );
      await tx.execute(
        sql`INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,actor_user_id) VALUES (${uuidv7()},${tenantId},${id},'opted_out','staff','customer_request',${u1})`,
      );
      await tx.execute(
        sql`INSERT INTO customer_clinical_profiles (id,tenant_id,customer_id,skin_condition_enc,key_version,updated_by) VALUES (${uuidv7()},${tenantId},${id},${envelope},1,${u1})`,
      );
      const noteId = uuidv7();
      await tx.execute(
        sql`INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id) VALUES (${noteId},${tenantId},${id},${b},'doctor_note',${envelope},1,${u1})`,
      );
      // S13-03a: one metrics row per appointment and one visibility row per item, per lineage customer.
      await tx.execute(
        sql`INSERT INTO customer_clinical_session_metrics (id,tenant_id,customer_id,appointment_id,metrics_enc,key_version,recorded_by,updated_by) VALUES (${uuidv7()},${tenantId},${id},${appointmentId},${envelope},1,${u1},${u1})`,
      );
      await tx.execute(
        sql`INSERT INTO customer_clinical_visibility (tenant_id,item_kind,item_id,customer_id,visibility,updated_by) VALUES (${tenantId},'note',${noteId},${id},'customer',${u1})`,
      );
      await tx.execute(
        sql`INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by) VALUES (${uuidv7()},${tenantId},${id},'before',${`tenants/${tenantId}/clinical/${id}/${uuidv7()}.jpg`},'image/jpeg',1024,${u1})`,
      );
      // A match import row keeps the customer it was matched to.
      const importId = uuidv7();
      await tx.execute(
        sql`INSERT INTO customer_imports (id,tenant_id,created_by,kind,file_key,file_bytes,row_count,branch_ids,preview_valid,preview_duplicate,preview_invalid,file_expires_at) VALUES (${importId},${tenantId},${u1},'match',${`tenants/${tenantId}/imports/${importId}.xlsx`},1,1,ARRAY[${b}]::uuid[],1,0,0,now()+interval '1 hour')`,
      );
      await tx.execute(
        sql`INSERT INTO customer_import_rows (tenant_id,import_id,row_number,outcome,matched_by,customer_id) VALUES (${tenantId},${importId},2,'matched','code_name',${id})`,
      );
      // S36-01a: a call keeps the profile it was made with (one open call per customer).
      await tx.execute(
        sql`INSERT INTO calls (id,tenant_id,branch_id,customer_id,direction,status) VALUES (${uuidv7()},${tenantId},${b},${id},'inbound','ringing')`,
      );
      // S15-09a: conflict rows stay on their lineage customer; `third` is outside the merge.
      await tx.execute(
        sql`INSERT INTO customer_identity_conflicts (id,tenant_id,kind,customer_id,other_customer_id) VALUES (${uuidv7()},${tenantId},'phone',${id},${third})`,
      );
    }
    await tx.execute(
      sql`UPDATE customers SET merged_into_id=${m},merged_at=now() WHERE id=${child}`,
    );
    await tx.execute(
      sql`INSERT INTO customer_merges (id,tenant_id,kept_customer_id,merged_customer_id,actor_user_id,moved) VALUES (${uuidv7()},${tenantId},${m},${child},${u1},'{}')`,
    );
  });
  return { tenantId, b, c, u1, u2, k, m, child, third, account1, account2, tag1, tag2 };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const merge = (a: Fixture) =>
  withTenant(a.tenantId, async (tx) => {
    expect(await lockMergePair(tx, access(a.u1), all, a.k, a.m)).toHaveLength(2);
    return applyMerge(tx, { keptId: a.k, mergedId: a.m, actor: { kind: 'user', userId: a.u1 } });
  });

it('moves links, unions assignments and tags, preserves lineage and account identities', async () => {
  const a = await fixture();
  const result = await merge(a);
  const moved = {
    identities: 2,
    global_ids: 0,
    conversations: 1,
    assignees: 1,
    tags: 1,
    merged_children: 1,
  };
  expect(result.moved).toEqual(moved);
  await withTenant(a.tenantId, async (tx) => {
    expect((await tx.execute(sql`SELECT current_user AS role`)).rows).toEqual([
      { role: 'spa_app' },
    ]);
    expect(
      (
        await tx.execute(
          sql`SELECT id,merged_into_id,version,merged_at IS NOT NULL AS stamped FROM customers WHERE id IN (${a.m},${a.child}) ORDER BY id`,
        )
      ).rows,
    ).toEqual(
      [
        { id: a.m, merged_into_id: a.k, version: 2, stamped: true },
        { id: a.child, merged_into_id: a.k, version: 1, stamped: true },
      ].sort((x, y) => x.id.localeCompare(y.id)),
    );
    expect(
      (
        await tx.execute(
          sql`SELECT user_id,kind FROM customer_assignees WHERE customer_id=${a.k} ORDER BY user_id`,
        )
      ).rows,
    ).toEqual(
      [
        { user_id: a.u1, kind: 'sale' },
        { user_id: a.u2, kind: 'doctor' },
      ].sort((x, y) => x.user_id.localeCompare(y.user_id)),
    );
    expect(
      (
        await tx.execute(
          sql`SELECT tag_id FROM customer_tags WHERE customer_id=${a.k} ORDER BY tag_id`,
        )
      ).rows,
    ).toEqual([a.tag1, a.tag2].sort().map((tag_id) => ({ tag_id })));
    for (const table of [
      'customer_identities',
      'customer_global_ids',
      'customer_accounts',
      'conversations',
      'customer_assignees',
      'customer_tags',
    ])
      expect(
        (await tx.execute(sql`SELECT 1 FROM ${sql.identifier(table)} WHERE customer_id=${a.m}`))
          .rows,
      ).toEqual([]);
    expect((await tx.execute(sql`SELECT customer_id FROM customer_accounts`)).rows).toEqual([
      { customer_id: a.k },
    ]);
    expect(
      (await tx.execute(sql`SELECT customer_id FROM customer_phone_claims ORDER BY customer_id`))
        .rows,
    ).toEqual([a.k, a.m].sort().map((customer_id) => ({ customer_id })));
    for (const [table, mode] of Object.entries(CUSTOMER_LINKS))
      if (mode === 'lineage') {
        expect(
          (
            await tx.execute(
              sql`SELECT customer_id FROM ${sql.identifier(table)} WHERE customer_id=ANY(${customerLineage(sql`${a.k}::uuid`)}) ORDER BY customer_id`,
            )
          ).rows,
        ).toEqual([a.k, a.m, a.child].sort().map((customer_id) => ({ customer_id })));
      }
    expect(
      (
        await tx.execute(
          sql`SELECT customer_id,channel_account_id,value FROM customer_identities WHERE kind='zalo_uid' ORDER BY channel_account_id`,
        )
      ).rows,
    ).toEqual(
      [a.account1, a.account2].sort().map((channel_account_id) => ({
        customer_id: a.k,
        channel_account_id,
        value: 'same-synthetic-uid',
      })),
    );
    expect(
      (await tx.execute(sql`SELECT id,moved FROM customer_merges WHERE merged_customer_id=${a.m}`))
        .rows,
    ).toEqual([{ id: result.mergeId, moved }]);
    expect(
      (await tx.execute(sql`SELECT customer_id FROM conversations ORDER BY customer_id`)).rows,
    ).toEqual([a.k, a.k, a.child].sort().map((customer_id) => ({ customer_id })));
  });
});

it('applyMerge moves global ids to the kept customer', async () => {
  // S15-14a (ADR 0003 M13): synthetic globalIds; the kept profile ends up owning both.
  const a = await fixture();
  await withTenant(a.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customer_global_ids
      (tenant_id,global_id,customer_id,source_channel_account_id) VALUES
      (${a.tenantId},'synthetic-gid-merged',${a.m},${a.account1}),
      (${a.tenantId},'synthetic-gid-kept',${a.k},${a.account2})`);
  });
  const result = await merge(a);
  expect(result.moved.global_ids).toBe(1);
  await withTenant(a.tenantId, async (tx) => {
    expect(
      (
        await tx.execute(
          sql`SELECT global_id,customer_id,source_channel_account_id FROM customer_global_ids ORDER BY global_id`,
        )
      ).rows,
    ).toEqual([
      {
        global_id: 'synthetic-gid-kept',
        customer_id: a.k,
        source_channel_account_id: a.account2,
      },
      {
        global_id: 'synthetic-gid-merged',
        customer_id: a.k,
        source_channel_account_id: a.account1,
      },
    ]);
    expect(
      (await tx.execute(sql`SELECT moved FROM customer_merges WHERE id=${result.mergeId}`)).rows,
    ).toEqual([{ moved: expect.objectContaining({ global_ids: 1 }) }]);
  });
});

it('locks only the intersection of view and edit scopes, including merged rows', async () => {
  const a = await fixture();
  const b = await fixture();
  await withTenant(a.tenantId, async (tx) => {
    // S15-06b (ADR 0003 M6): k is a member of b through a 1-1 thread on account2 (created at b);
    // third (primary c) has no membership of b.
    await tx.insert(conversations).values({
      id: uuidv7(),
      tenantId: a.tenantId,
      customerId: a.k,
      channelAccountId: a.account2,
      branchId: a.b,
      threadType: 'user',
      threadId: 'synthetic-thread-k',
      statusAt: new Date(),
      lastMessageAt: new Date(),
    });
    const branch = { ...all, all: false, branchIds: [a.b] };
    const assigned = { ...all, all: false, assigned: true };
    expect(await lockMergePair(tx, access(a.u1), all, a.k, a.m)).toHaveLength(2);
    expect(await lockMergePair(tx, access(a.u1, branch), all, a.k, a.third)).toHaveLength(1);
    expect(await lockMergePair(tx, access(a.u1), branch, a.k, a.third)).toHaveLength(1);
    expect(await lockMergePair(tx, access(a.u1, assigned), all, a.k, a.m)).toHaveLength(1);
    expect(await lockMergePair(tx, access(a.u1), assigned, a.k, a.m)).toHaveLength(1);
    expect(await lockMergePair(tx, access(a.u1), all, b.k, b.m)).toEqual([]);
    expect(await lockMergePair(tx, access(a.u1), all, 'invalid', a.m)).toEqual([]);
    expect(await lockMergePair(tx, access(a.u1), { ...all, all: false }, a.k, a.m)).toEqual([]);
    expect(await lockMergePair(tx, access(a.u1), all, a.child, a.k)).toContainEqual(
      expect.objectContaining({ id: a.child, mergedIntoId: a.m }),
    );
  });
});

it('serializes reverse pair locks and returns the committed merge state', async () => {
  const a = await fixture();
  let release!: () => void;
  let locked!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const first = withTenant(a.tenantId, async (tx) => {
    await lockMergePair(tx, access(a.u1), all, a.k, a.m);
    locked();
    await hold;
    return applyMerge(tx, { keptId: a.k, mergedId: a.m, actor: { kind: 'user', userId: a.u1 } });
  });
  await ready;
  let finished = false;
  const second = withTenant(a.tenantId, (tx) =>
    lockMergePair(tx, access(a.u1), all, a.m, a.k),
  ).then((rows) => {
    finished = true;
    return rows;
  });
  try {
    await sleep(300);
    expect(finished).toBe(false);
  } finally {
    release();
  }
  await first;
  expect(await second).toContainEqual(expect.objectContaining({ id: a.m, mergedIntoId: a.k }));
});

it('matches only current phone claims in both directions and collects M6 branches of the pair', async () => {
  const a = await fixture();
  await withTenant(a.tenantId, async (tx) => {
    expect(await hasPhoneClaimBetween(tx, a.k, a.m)).toBe(false);
    await tx.execute(
      sql`INSERT INTO customer_identities (id,tenant_id,customer_id,kind,value,value_bidx) VALUES (${uuidv7()},${a.tenantId},${a.k},'phone','+84900000002',decode(repeat('bb',32),'hex'))`,
    );
    expect(await hasPhoneClaimBetween(tx, a.k, a.m)).toBe(true);
    expect(await hasPhoneClaimBetween(tx, a.m, a.k)).toBe(true);
    await tx.execute(
      sql`DELETE FROM customer_identities WHERE customer_id=${a.k} AND kind='phone'`,
    );
    await tx.execute(
      sql`INSERT INTO customer_identities (id,tenant_id,customer_id,kind,value,value_bidx) VALUES (${uuidv7()},${a.tenantId},${a.third},'phone','+84900000002',decode(repeat('bb',32),'hex'))`,
    );
    expect(await hasPhoneClaimBetween(tx, a.k, a.m)).toBe(false);
    // S15-06b (ADR 0003 M6): the fixture gives k a 1-1 conversation on account2 (branch b) and m
    // one on account1 (branch c), and an appointment at b each, so the pair already spans {b, c}.
    expect((await mergeBranchIds(tx, a.k, a.m)).sort()).toEqual([a.b, a.c].sort());
    const service = uuidv7();
    await tx.execute(sql`INSERT INTO services (id,tenant_id,name,duration_minutes,cleanup_minutes)
      VALUES (${service},${a.tenantId},'Treatment',30,0)`);
    const [e, f] = [uuidv7(), uuidv7()];
    for (const id of [e, f]) {
      await tx.insert(branches).values({ id, tenantId: a.tenantId, name: `Branch ${id}` });
      await tx.execute(sql`INSERT INTO branch_services (tenant_id,branch_id,service_id)
        VALUES (${a.tenantId},${id},${service})`);
    }
    const appointmentAt = (customerId: string, branchId: string) =>
      tx.execute(sql`INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,
          starts_at,ends_at,blocked_until,status,source,created_by)
        VALUES (${uuidv7()},${a.tenantId},${customerId},${branchId},${service},now()+interval '1 day',
          now()+interval '1 day 30 minutes',now()+interval '1 day 30 minutes','cancelled','staff',${a.u1})`);
    // An appointment outside the pair's lineages (branch e) does not count.
    await appointmentAt(a.third, e);
    expect((await mergeBranchIds(tx, a.k, a.m)).sort()).toEqual([a.b, a.c].sort());
    // A cancelled appointment on `child` (merged into m) counts for m's lineage (branch f).
    await appointmentAt(a.child, f);
    expect((await mergeBranchIds(tx, a.k, a.m)).sort()).toEqual([a.b, a.c, f].sort());
    // A branch added to the account list counts on the next call.
    const d = uuidv7();
    await tx.insert(branches).values({ id: d, tenantId: a.tenantId, name: `Branch ${d}` });
    await tx.execute(sql`INSERT INTO channel_account_branches (tenant_id,channel_account_id,branch_id)
      VALUES (${a.tenantId},${a.account1},${d})`);
    expect((await mergeBranchIds(tx, a.k, a.m)).sort()).toEqual([a.b, a.c, d, f].sort());
  });
});

it('assignee union reports only new users and is idempotent after removal', async () => {
  const a = await fixture();
  await withTenant(a.tenantId, async (tx) => {
    await lockMergePair(tx, access(a.u1), all, a.k, a.m);
    expect(await mergeAssignees(tx, a.k, a.m)).toEqual({ added: [a.u1] });
    expect(await mergeAssignees(tx, a.k, a.m)).toEqual({ added: [] });
  });
});

const portalAccountOf = (a: Fixture, customerId: string) =>
  withTenant(a.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(
      sql`SELECT id FROM customer_accounts WHERE customer_id=${customerId}`,
    );
    return rows[0]!.id;
  });
const portalSessions = (a: Fixture) =>
  withTenant(a.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ revoked_at: Date | null; revoke_reason: string | null }>(
      sql`SELECT revoked_at, revoke_reason FROM customer_sessions ORDER BY id`,
    );
    return rows;
  });
const sessionsRevokedAudits = (a: Fixture) =>
  withTenant(a.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ after: Record<string, unknown> }>(
      sql`SELECT after FROM audit_logs WHERE action='portal.sessions_revoked'`,
    );
    return rows;
  });

it('revokes the merged profile app sessions, audits the count and keeps `moved` unchanged', async () => {
  const a = await fixture();
  const accountId = await portalAccountOf(a, a.m);
  await withTenant(a.tenantId, async (tx) => {
    await insertSession(tx, { accountId, tokenDigest: randomBytes(32) });
  });
  const result = await merge(a);
  expect(result.revokedSessions).toBe(1);
  expect(result.moved).toEqual({
    identities: 2,
    global_ids: 0,
    conversations: 1,
    assignees: 1,
    tags: 1,
    merged_children: 1,
  });
  const rows = await portalSessions(a);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.revoked_at).not.toBeNull();
  expect(rows[0]!.revoke_reason).toBe('merged');
  expect(await sessionsRevokedAudits(a)).toEqual([{ after: { reason: 'merged', count: 1 } }]);
  expect(await portalAccountOf(a, a.k)).toBe(accountId); // the account follows the kept profile
});

it('revokes nothing and audits nothing when the merged profile has no live session', async () => {
  const a = await fixture();
  const result = await merge(a);
  expect(result.revokedSessions).toBe(0);
  expect(await sessionsRevokedAudits(a)).toEqual([]);
});
