// Owner 25/12/2026 (lookupUnknown); CLAUDE.md invariants 1, 5, 6, 7. Stores what Zalo answered for the
// phone of a pending recipient: the uid joins that very customer on the sending account only, then
// the feed opens the thread and queues the message as for any known uid. The phone, uid and globalId
// never leave the transaction (no log, audit, error or reason code carries them).
import { isPlatformBlockedGlobalId, type PhoneLookupResult } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { linkFoundUid } from '../customer/found-uid-link.js';
import { isSelf } from '../customer/import/import-lookup.repository.js';
import { type PhoneToLookUp, skipPendingRecipient } from './campaign-feed.repository.js';

/** Answers without a verdict for one phone before the recipient is skipped. */
export const LOOKUP_MAX_ATTEMPTS = 2;
/** A timeout often means Zalo was never asked (the command waited behind others). */
export const LOOKUP_MAX_TIMEOUTS = 5;

/** True when the recipient can be fed at once. */
export async function settleLookup(
  tx: Tx,
  recipientId: string,
  asked: PhoneToLookUp,
  result: PhoneLookupResult,
): Promise<boolean> {
  // Quota taken by staff, or the session is down: nothing was asked, a later turn tries again.
  if (result.status === 'rate_limited' || result.status === 'not_connected') return false;
  // Cancelled, removed or merged meanwhile, or the phone left the customer: the feed decides again.
  const { rows } = await tx.execute(sql`SELECT 1 FROM campaign_recipients r
    JOIN customers c ON c.tenant_id = r.tenant_id AND c.id = r.customer_id
    WHERE r.id = ${recipientId}::uuid AND r.status = 'pending' AND c.merged_into_id IS NULL
      AND EXISTS (SELECT 1 FROM customer_identities i WHERE i.customer_id = c.id
        AND i.kind = 'phone' AND i.value = ${asked.phone})`);
  if (rows.length === 0) return false;
  if (result.status === 'failed') {
    const tried = await tx.execute<{ n: number }>(sql`UPDATE campaign_recipients
      SET lookup_attempts = lookup_attempts + 1, updated_at = clock_timestamp()
      WHERE id = ${recipientId}::uuid AND status = 'pending' RETURNING lookup_attempts::int AS n`);
    const most = result.reason === 'timeout' ? LOOKUP_MAX_TIMEOUTS : LOOKUP_MAX_ATTEMPTS;
    if ((tried.rows[0]?.n ?? 0) >= most)
      await skipPendingRecipient(tx, recipientId, 'lookup_failed');
    return false;
  }
  // Zalo's own accounts and the sending account itself are nobody to message.
  if (
    result.status !== 'found' ||
    isPlatformBlockedGlobalId(result.globalId) ||
    (await isSelf(tx, asked.account, result.uid))
  ) {
    await skipPendingRecipient(tx, recipientId, 'zalo_not_found');
    return false;
  }
  const linked = await linkFoundUid(tx, {
    customerId: asked.customer,
    accountId: asked.account,
    uid: result.uid,
    globalId: result.globalId,
    name: result.name ?? null,
    strict: true,
  });
  if (linked === null) await skipPendingRecipient(tx, recipientId, 'zalo_conflict');
  return linked !== null;
}
