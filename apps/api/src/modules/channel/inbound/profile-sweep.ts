import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { ZALO_PROFILE_WAIT_MS } from '@spamkt/shared';
import type { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { withTenant } from '../../../platform/db/index.js';
import { phoneBlindIndex } from '../../customer/customer-write.service.js';
import { linkZaloPhone, markProfileLookup } from '../../customer/zalo-profile-link.js';
import { requestZaloProfile } from './profile-client.js';

const BACKOFF_MS = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000];
export async function processDueProfileLookups(
  tenantId: string,
  deps: {
    redis: Redis;
    crypto: CryptoService;
    waitMs?: number;
    limit?: number;
  },
) {
  const rows = await withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<{
          accountId: string;
          uid: string;
          attempts: number;
        }>(sql`SELECT l.channel_account_id AS "accountId", l.uid, l.attempts FROM zalo_profile_lookups l
    JOIN channel_accounts a ON a.tenant_id = l.tenant_id AND a.id = l.channel_account_id
    WHERE l.status = 'pending' AND l.next_attempt_at <= now() AND a.lifecycle = 'active'
    ORDER BY l.next_attempt_at, l.channel_account_id, l.uid LIMIT ${Math.min(20, Math.max(0, Math.floor(deps.limit ?? 20)))}`)
      ).rows,
  );
  for (const row of rows) {
    const reply = await requestZaloProfile(
      deps.redis,
      { tenantId, channelAccountId: row.accountId, uid: row.uid },
      deps.waitMs ?? ZALO_PROFILE_WAIT_MS,
    );
    await withTenant(tenantId, async (tx) => {
      // Concurrent jobs may have read the same candidate. Re-check the attempt under its row lock.
      const current = await tx.execute(sql`SELECT 1 FROM zalo_profile_lookups l
        JOIN channel_accounts a ON a.tenant_id = l.tenant_id AND a.id = l.channel_account_id
        WHERE l.channel_account_id = ${row.accountId} AND l.uid = ${row.uid}
          AND l.status = 'pending' AND l.attempts = ${row.attempts} AND l.next_attempt_at <= now()
          AND a.lifecycle = 'active' FOR UPDATE OF l`);
      if (!current.rows.length) return;
      if (reply && reply.status !== 'error') {
        if (reply.status === 'found' && reply.phone) {
          const owner = (
            await tx.execute<{ id: string }>(sql`
            SELECT COALESCE(c.merged_into_id, c.id) AS id FROM customer_identities i
            JOIN customers c ON c.tenant_id = i.tenant_id AND c.id = i.customer_id
            WHERE i.kind = 'zalo_uid' AND i.channel_account_id = ${row.accountId} AND i.value = ${row.uid}`)
          ).rows[0];
          // A lookup never creates a customer or moves the UID's conversations.
          if (!owner) return;
          await linkZaloPhone(tx, {
            accountId: row.accountId,
            phone: reply.phone,
            uidOwner: owner.id,
            bidx: await phoneBlindIndex(deps.crypto, tx, tenantId, reply.phone),
          });
        }
        await markProfileLookup(tx, {
          ...row,
          status: reply.status === 'found' && (reply.phone || reply.globalId) ? 'done' : 'missing',
        });
      } else {
        const attempts = row.attempts + 1;
        const now = (await tx.execute<{ at: string }>(sql`SELECT now()::text AS at`)).rows[0]!.at;
        await markProfileLookup(tx, {
          ...row,
          attempts,
          status: attempts >= 10 ? 'failed' : 'pending',
          nextAttemptAt: new Date(Date.parse(now) + BACKOFF_MS[Math.min(attempts - 1, 4)]!),
          lastError: reply?.status === 'error' ? reply.code : 'timeout',
        });
      }
    });
  }
}
