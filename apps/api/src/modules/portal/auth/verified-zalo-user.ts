// Phone → Zalo uid from OUR OWN history of Zalo-confirmed answers, to spare the `findUser` budget
// (30 per hour per sender, A16). The only source is a remote code that was CONSUMED for this phone
// on this sender account: its `lookup_uid` came from `findUser` and the holder of that uid then typed
// the code, so it is a proof that this Zalo user holds this phone. CRM data (customer_identities,
// channel_contacts) is never a source: phones there are typed by staff or the customer and are not
// confirmed by Zalo (PR #2337 review). Never another account's row (CLAUDE.md invariant 5), never an
// old one (a phone can be reissued): rows older than MAX_AGE_DAYS are ignored. Runs inside the
// caller's `withTenant`.
import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';

export const VERIFIED_UID_MAX_AGE_DAYS = 90;

export interface VerifiedZaloUser {
  readonly uid: string;
  readonly globalId: string | null;
}

export async function findVerifiedZaloUser(
  tx: Tx,
  phoneBidx: Buffer,
  senderChannelAccountId: string,
): Promise<VerifiedZaloUser | undefined> {
  const { rows } = await tx.execute<{ lookup_uid: string; lookup_global_id: string | null }>(sql`
    SELECT lookup_uid, lookup_global_id FROM customer_verification_codes
    WHERE tenant_id = current_setting('app.tenant_id')::uuid
      AND phone_bidx = ${phoneBidx}
      AND source = 'remote'
      AND sender_channel_account_id = ${senderChannelAccountId}::uuid
      AND consumed_at IS NOT NULL
      AND consumed_at > now() - make_interval(days => ${VERIFIED_UID_MAX_AGE_DAYS})
      AND lookup_uid IS NOT NULL
    ORDER BY consumed_at DESC
    LIMIT 1`);
  const row = rows[0];
  return row === undefined ? undefined : { uid: row.lookup_uid, globalId: row.lookup_global_id };
}
