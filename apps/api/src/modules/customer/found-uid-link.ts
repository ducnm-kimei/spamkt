// CLAUDE.md invariants 1, 5, 7; ADR 0003 M13, M17. Stores the Zalo uid a phone lookup returned as an
// identity of the phone's customer, on the looked-up account only, with the Zalo name it answered
// (never an alias, never over a name already kept). Shared by the appointment notice, campaign and
// import lookups. Nothing here logs or throws an identity.
import { normalizeZaloDisplayName } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { absorbSyncedStranger, applyGlobalId, lockGlobalId } from './customer-global-id.js';

/** The customer that now owns the uid, or null when it stays with another one. The caller holds no
 * customer lock: the globalId lock comes first. */
export async function linkFoundUid(
  tx: Tx,
  input: {
    customerId: string;
    accountId: string;
    uid: string;
    globalId: string | null;
    /** The display name the lookup returned; unusable or blank counts as none. */
    name: string | null;
    /** Refuse when the globalId says this Zalo is another customer (the conflict stays recorded):
     * a campaign must not reach an opted-out person through a second profile. */
    strict?: boolean;
  },
): Promise<string | null> {
  const { customerId, accountId, uid, globalId } = input;
  // The uid owner on this account (effective customer), or undefined.
  const uidOwner = async () =>
    (
      await tx.execute<{ id: string }>(sql`SELECT COALESCE(c.merged_into_id, c.id)::text AS id
        FROM customer_identities ci
        JOIN customers c ON c.tenant_id = ci.tenant_id AND c.id = ci.customer_id
        WHERE ci.channel_account_id = ${accountId}::uuid AND ci.kind = 'zalo_uid'
          AND ci.value = ${uid}
        LIMIT 1`)
    ).rows[0]?.id;
  const early = await uidOwner();
  if (early !== undefined && early !== customerId) {
    // cgid before the customer locks (M17); applyGlobalId below re-takes it.
    if (globalId !== null) await lockGlobalId(tx, globalId);
    const joined = await absorbSyncedStranger(tx, {
      keptId: customerId,
      strangerId: early,
      accountId,
      globalId,
    });
    if (!joined) return null;
  }
  // applyGlobalId first: it takes the g advisory lock and then the customer locks itself, so we
  // hold no customer lock yet (it may merge a clean provisional owner into the g owner).
  let eff = customerId;
  if (globalId !== null) {
    const applied = await applyGlobalId(tx, {
      globalId,
      accountId,
      uidOwner: eff,
      audit: new AuditWriter(),
    });
    if (input.strict === true && applied.outcome === 'conflict') return null;
    eff = applied.customerId;
  }
  // Lock the effective customer; follow a merge that happened meanwhile until stable.
  for (let hops = 0; ; hops += 1) {
    const row = (
      await tx.execute<{ merged: string | null }>(sql`SELECT merged_into_id::text AS merged
        FROM customers WHERE id = ${eff}::uuid FOR NO KEY UPDATE`)
    ).rows[0];
    if (row === undefined || hops > 8) return null;
    if (row.merged === null) break;
    eff = row.merged;
  }
  // The lookup may answer the friend alias (tên gợi nhớ): that is not the person's Zalo name.
  const looked = normalizeZaloDisplayName(input.name);
  const isAlias =
    looked !== null &&
    (
      await tx.execute(sql`SELECT 1 FROM channel_contacts
        WHERE channel_account_id = ${accountId}::uuid AND kind = 'user' AND external_id = ${uid}
          AND btrim(alias_name) = ${looked}`)
    ).rows.length > 0;
  const name = isAlias ? null : looked;
  await tx.execute(sql`INSERT INTO customer_identities
    (id, tenant_id, customer_id, kind, value, channel_account_id, display_name)
    VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${eff}::uuid,
      'zalo_uid', ${uid}, ${accountId}::uuid, ${name})
    ON CONFLICT (tenant_id, channel_account_id, value) WHERE kind = 'zalo_uid' DO NOTHING`);
  if ((await uidOwner()) !== eff) return null;
  if (name !== null)
    await tx.execute(sql`UPDATE customer_identities SET display_name = ${name}, updated_at = now()
      WHERE channel_account_id = ${accountId}::uuid AND kind = 'zalo_uid' AND value = ${uid}
        AND NULLIF(btrim(display_name), '') IS NULL`);
  return eff;
}
