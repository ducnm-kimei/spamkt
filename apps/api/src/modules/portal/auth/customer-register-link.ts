// S11-05a; ADR 0003 M13, M17, A1, A17; CLAUDE.md invariants 1, 4, 5. Picks or creates the customer
// profile of a verified register proof, adds the identities it proves and records conflicts, inside
// the caller's withTenant (spa_app, RLS). Lock order (erd.md §19): sender account (FOR SHARE) ->
// cgid -> cphone -> customers in ascending id. Merges only an untouched friend-list stranger holding
// the proven UID into the phone owner (M18), never renames an existing profile, never
// logs or throws the phone, UID, globalId or name.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Sensitive } from '../../../platform/crypto/sensitive.js';
import { sqlStateOf, type Tx } from '../../../platform/db/index.js';
import {
  absorbSyncedStranger,
  globalIdOwner,
  insertGlobalId,
  lockGlobalId,
} from '../../customer/customer-global-id.js';
import { writeCustomerCreatedEvent } from '../../customer/customer-events.js';
import {
  insertProfilePhone,
  lockProfilePhone,
  phoneOwner,
  recordIdentityConflict,
} from '../../customer/zalo-profile-link.js';

export interface RegisterProof {
  source: 'remote' | 'counter';
  senderChannelAccountId: string | null;
  lookupUid: string | null;
  lookupGlobalId: string | null;
  counterCustomerId: string | null;
  phoneBidx: Buffer;
  phoneE164: Sensitive<string>;
}
/** Who creates the profile: the customer (portal) or staff (S34-02c). */
type ProfileSource = 'customer_app' | 'manual';
export type RegisterLinkResult =
  | {
      kind: 'linked';
      customerId: string;
      via: 'phone' | 'zalo_uid' | 'global_id' | 'counter' | 'created';
      phoneAdded: boolean;
      uidAdded: boolean;
      globalIdAdded: boolean;
    }
  | { kind: 'conflict'; reason: 'owners_differ' | 'uid_other' | 'global_id_other' };

const tenant = sql`current_setting('app.tenant_id')::uuid`;
const MAX_ATTEMPTS = 5;
const GLOBAL_ID_FORMAT = /^[A-Za-z0-9_-]{1,128}$/;
type Owners = { P: string | null; U: string | null; G: string | null; C: string | null };
const notNull = (v: string | null): v is string => v !== null;

// A malformed g is treated as missing: never guessed, never stored. A g is stored with its sender
// account (NOT NULL), so a counter proof, which has none, never carries one.
const globalIdOf = (p: RegisterProof) =>
  p.source === 'remote' &&
  p.senderChannelAccountId !== null &&
  p.lookupGlobalId !== null &&
  GLOBAL_ID_FORMAT.test(p.lookupGlobalId)
    ? p.lookupGlobalId
    : null;
const uidOf = (p: RegisterProof) =>
  p.source === 'remote' &&
  p.senderChannelAccountId !== null &&
  p.lookupUid !== null &&
  p.lookupUid.length >= 1 &&
  p.lookupUid.length <= 128
    ? { sender: p.senderChannelAccountId, uid: p.lookupUid }
    : null;

/** First locking work of the transaction. FOR SHARE on the sender conflicts with the ingest and
 * contact-sweep FOR NO KEY UPDATE (a message of the same UID cannot create its own customer in
 * parallel) but not with another register. */
export async function lockRegisterIdentity(tx: Tx, p: RegisterProof): Promise<void> {
  if (p.source === 'remote' && p.senderChannelAccountId !== null)
    await tx.execute(sql`SELECT lifecycle FROM channel_accounts
      WHERE tenant_id = ${tenant} AND id = ${p.senderChannelAccountId}::uuid FOR SHARE`);
  const g = globalIdOf(p);
  if (g !== null) await lockGlobalId(tx, g);
  await lockProfilePhone(tx, p.phoneBidx);
}

const effective = async (tx: Tx, id: string) =>
  (
    await tx.execute<{ id: string }>(sql`SELECT COALESCE(merged_into_id, id) AS id FROM customers
      WHERE tenant_id = ${tenant} AND id = ${id}::uuid`)
  ).rows[0]?.id ?? null;

async function readOwners(tx: Tx, p: RegisterProof): Promise<Owners> {
  const u = uidOf(p);
  const g = globalIdOf(p);
  const uidOwner = u
    ? ((
        await tx.execute<{ id: string }>(sql`
      SELECT COALESCE(c.merged_into_id, c.id) AS id FROM customer_identities i
      JOIN customers c ON c.tenant_id = i.tenant_id AND c.id = i.customer_id
      WHERE i.tenant_id = ${tenant} AND i.kind = 'zalo_uid'
        AND i.channel_account_id = ${u.sender}::uuid AND i.value = ${u.uid}`)
      ).rows[0]?.id ?? null)
    : null;
  let counterOwner: string | null = null;
  if (p.source === 'counter') {
    counterOwner = p.counterCustomerId === null ? null : await effective(tx, p.counterCustomerId);
    if (counterOwner === null) throw new Error('REGISTER_LINK_COUNTER_CUSTOMER_MISSING');
  }
  return {
    P: await phoneOwner(tx, p.phoneBidx),
    U: uidOwner,
    G: g === null ? null : await globalIdOwner(tx, g),
    C: counterOwner,
  };
}

/** True when the effective customer `x` has a row in the joined `from` (customers aliased `c`). */
const holds = async (tx: Tx, x: string, from: SQL): Promise<boolean> =>
  (await tx.execute(sql`SELECT 1 ${from} AND COALESCE(c.merged_into_id, c.id) = ${x}::uuid`)).rows
    .length > 0;
const holdsIdentity = (tx: Tx, x: string, kind: 'phone' | 'zalo_uid', sender?: string) =>
  holds(
    tx,
    x,
    sql`FROM customer_identities i JOIN customers c ON c.tenant_id = i.tenant_id AND c.id = i.customer_id
      WHERE i.tenant_id = ${tenant} AND i.kind = ${kind}
        AND (${sender ?? null}::uuid IS NULL OR i.channel_account_id = ${sender ?? null}::uuid)`,
  );
const holdsGlobalId = (tx: Tx, x: string) =>
  holds(
    tx,
    x,
    sql`FROM customer_global_ids g JOIN customers c ON c.tenant_id = g.tenant_id AND c.id = g.customer_id
      WHERE g.tenant_id = ${tenant}`,
  );

async function recordConflicts(tx: Tx, p: RegisterProof, owners: Owners): Promise<void> {
  const labelled: [string, string | null][] =
    p.source === 'remote'
      ? [
          ['P', owners.P],
          ['U', owners.U],
          ['G', owners.G],
        ]
      : [
          ['P', owners.P],
          ['C', owners.C],
        ];
  for (const [i, [labelA, a]] of labelled.entries())
    for (const [labelB, b] of labelled.slice(i + 1)) {
      if (a === null || b === null || a === b) continue;
      await recordIdentityConflict(tx, {
        kind: labelA === 'G' || labelB === 'G' ? 'global_id' : 'phone',
        customerId: a < b ? a : b,
        otherCustomerId: a < b ? b : a,
        channelAccountId: p.source === 'remote' ? p.senderChannelAccountId : null,
      });
    }
}

async function attempt(
  tx: Tx,
  p: RegisterProof,
  fullName: string | null,
  source: ProfileSource,
): Promise<RegisterLinkResult | 'retry'> {
  const g = globalIdOf(p);
  const u = uidOf(p);
  let owners = await readOwners(tx, p);
  if (
    p.source === 'remote' &&
    owners.P !== null &&
    owners.U !== null &&
    owners.P !== owners.U &&
    (await absorbSyncedStranger(tx, {
      keptId: owners.P,
      strangerId: owners.U,
      accountId: p.senderChannelAccountId!,
      globalId: globalIdOf(p),
    }))
  )
    owners = await readOwners(tx, p);
  const ids = [...new Set(Object.values(owners).filter(notNull))].sort();
  if (ids.length) {
    const locked = await tx.execute<{ merged: string | null }>(sql`
      SELECT merged_into_id AS merged FROM customers WHERE tenant_id = ${tenant}
        AND id IN (${sql.join(
          ids.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})
      ORDER BY id FOR NO KEY UPDATE`);
    if (locked.rows.length !== ids.length || locked.rows.some((row) => row.merged !== null))
      return 'retry';
    const again = await readOwners(tx, p);
    if (
      again.P !== owners.P ||
      again.U !== owners.U ||
      again.G !== owners.G ||
      again.C !== owners.C
    )
      return 'retry';
  }
  const { P, U, G, C } = owners;
  const differ =
    p.source === 'counter' ? P !== null && P !== C : new Set([P, U, G].filter(notNull)).size > 1;
  if (differ) {
    await recordConflicts(tx, p, owners);
    return { kind: 'conflict', reason: 'owners_differ' };
  }
  let via: 'phone' | 'zalo_uid' | 'global_id' | 'counter' | 'created';
  let customerId: string | null;
  if (p.source === 'counter') {
    customerId = C;
    via = 'counter';
  } else if (P !== null) {
    customerId = P;
    via = 'phone';
  } else if (U !== null) {
    customerId = U;
    via = 'zalo_uid';
  } else if (G !== null) {
    customerId = G;
    via = 'global_id';
  } else {
    customerId = null;
    via = 'created';
  }
  // Write nothing: a pair (X, X) would break customer_identity_conflicts_distinct.
  if (customerId !== null) {
    if (u && U === null && (await holdsIdentity(tx, customerId, 'zalo_uid', u.sender)))
      return { kind: 'conflict', reason: 'uid_other' };
    if (g !== null && G === null && (await holdsGlobalId(tx, customerId)))
      return { kind: 'conflict', reason: 'global_id_other' };
  }
  const created = customerId === null;
  if (customerId === null) {
    customerId = uuidv7();
    // A1: the name is written only on a new profile (the caller trims it).
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${customerId}::uuid, ${tenant}, ${source}, ${fullName})`);
    await writeCustomerCreatedEvent(tx, { customerId, source });
  }
  const phoneAdded = P === null && (created || !(await holdsIdentity(tx, customerId, 'phone')));
  if (phoneAdded)
    await insertProfilePhone(tx, customerId, { phone: p.phoneE164.reveal(), bidx: p.phoneBidx });
  let uidAdded = false;
  if (u && U === null) {
    const sender = await tx.execute<{
      lifecycle: string;
    }>(sql`SELECT lifecycle FROM channel_accounts
      WHERE tenant_id = ${tenant} AND id = ${u.sender}::uuid`);
    if (sender.rows[0] !== undefined && sender.rows[0].lifecycle !== 'removed') {
      await tx.execute(sql`INSERT INTO customer_identities
        (id, tenant_id, customer_id, kind, value, channel_account_id)
        VALUES (${uuidv7()}, ${tenant}, ${customerId}::uuid, 'zalo_uid', ${u.uid}, ${u.sender}::uuid)`);
      uidAdded = true;
    }
  }
  const globalSender = p.senderChannelAccountId;
  const globalIdAdded = g !== null && G === null && globalSender !== null;
  if (globalIdAdded) await insertGlobalId(tx, { globalId: g, customerId, accountId: globalSender });
  return { kind: 'linked', customerId, via, phoneAdded, uidAdded, globalIdAdded };
}

/** One savepoint per attempt; a merge or a unique race seen during the attempt rolls it back and
 * re-reads. Conflict rows are written inside the savepoint and kept (it is released, not rolled back). */
export async function resolveRegisterLink(
  tx: Tx,
  p: RegisterProof,
  fullName: string | null,
  source: ProfileSource = 'customer_app',
): Promise<RegisterLinkResult> {
  for (let n = 0; n < MAX_ATTEMPTS; n++) {
    await tx.execute(sql`SAVEPOINT register_link`);
    let result: RegisterLinkResult | 'retry';
    try {
      result = await attempt(tx, p, fullName, source);
    } catch (error) {
      if (sqlStateOf(error) !== '23505') throw error;
      result = 'retry';
    }
    if (result === 'retry') await tx.execute(sql`ROLLBACK TO SAVEPOINT register_link`);
    await tx.execute(sql`RELEASE SAVEPOINT register_link`);
    if (result !== 'retry') return result;
  }
  throw new Error('REGISTER_LINK_RETRY_EXHAUSTED');
}
