import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { E164_PHONE_PATTERN, ZALO_PROFILE_WAIT_MS } from '@spamkt/shared';
import type { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { withTenant } from '../../../platform/db/index.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { applyGlobalId, lockGlobalId } from '../../customer/customer-global-id.js';
import { phoneBlindIndex } from '../../customer/customer-write.service.js';
import {
  applyZaloDisplayName,
  linkZaloPhone,
  lockProfilePhone,
  markProfileLookup,
} from '../../customer/zalo-profile-link.js';
import { saveProfileAvatarSource } from '../channel-avatar.js';
import { requestZaloProfile } from './profile-client.js';

const BACKOFF_MS = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000];
const PROFILE_SWEEP_BATCH = 5;
const RATE_LIMITED_WAIT_MS = 600_000;
export async function processDueProfileLookups(
  tenantId: string,
  deps: {
    redis: Redis;
    crypto: CryptoService;
    waitMs?: number;
    limit?: number;
    audit?: AuditWriter;
    saveAvatar?: typeof saveProfileAvatarSource;
  },
) {
  const audit = deps.audit ?? new AuditWriter();
  const saveAvatar = deps.saveAvatar ?? saveProfileAvatarSource;
  const limit = Math.min(
    PROFILE_SWEEP_BATCH,
    Math.max(0, Math.floor(deps.limit ?? PROFILE_SWEEP_BATCH)),
  );
  // A short committed claim precedes I/O; a crashed worker leaves work retryable after this lease.
  const leaseMs = (Math.max(0, deps.waitMs ?? ZALO_PROFILE_WAIT_MS) + 30_000) * PROFILE_SWEEP_BATCH;
  const rows = await withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<{
          accountId: string;
          uid: string;
          attempts: number;
          claimedUntil: string;
        }>(sql`WITH due AS (
      SELECT l.tenant_id, l.channel_account_id, l.uid FROM zalo_profile_lookups l
      JOIN channel_accounts a ON a.tenant_id = l.tenant_id AND a.id = l.channel_account_id
      WHERE l.status = 'pending' AND l.next_attempt_at <= now() AND a.lifecycle = 'active'
      ORDER BY l.next_attempt_at, l.channel_account_id, l.uid LIMIT ${limit}
      FOR UPDATE OF l SKIP LOCKED
    ) UPDATE zalo_profile_lookups l SET next_attempt_at = clock_timestamp() + make_interval(secs => ${leaseMs / 1000}),
        updated_at = now() FROM due
      WHERE l.tenant_id = due.tenant_id AND l.channel_account_id = due.channel_account_id AND l.uid = due.uid
      RETURNING l.channel_account_id AS "accountId", l.uid, l.attempts, l.next_attempt_at::text AS "claimedUntil"`)
      ).rows,
  );
  for (const row of rows) {
    const reply = await requestZaloProfile(
      deps.redis,
      { tenantId, channelAccountId: row.accountId, uid: row.uid },
      deps.waitMs ?? ZALO_PROFILE_WAIT_MS,
    );
    await withTenant(tenantId, async (tx) => {
      // A replaced claim cannot apply a stale reply or spend another attempt.
      const current = await tx.execute(sql`SELECT 1 FROM zalo_profile_lookups l
        JOIN channel_accounts a ON a.tenant_id = l.tenant_id AND a.id = l.channel_account_id
        WHERE l.channel_account_id = ${row.accountId} AND l.uid = ${row.uid}
          AND l.status = 'pending' AND l.attempts = ${row.attempts}
          AND l.next_attempt_at = ${row.claimedUntil}::timestamptz
          AND a.lifecycle = 'active' FOR UPDATE OF l`);
      if (!current.rows.length) return;
      const owner = (
        await tx.execute<{ id: string }>(sql`
        SELECT COALESCE(c.merged_into_id, c.id) AS id FROM customer_identities i
        JOIN customers c ON c.tenant_id = i.tenant_id AND c.id = i.customer_id
        WHERE i.kind = 'zalo_uid' AND i.channel_account_id = ${row.accountId} AND i.value = ${row.uid}`)
      ).rows[0];
      if (!owner) {
        await markProfileLookup(tx, { ...row, status: 'missing' });
        return;
      }
      let lastError: string = reply?.status === 'error' ? reply.code : 'timeout';
      if (reply && reply.status !== 'error') {
        let usable = true;
        // M17 lock order everywhere (ingest included): cgid -> cphone -> customers. The g lock is
        // taken first (re-entrant for applyGlobalId), then the phone lock linkZaloPhone needs.
        if (reply.status === 'found' && reply.globalId) await lockGlobalId(tx, reply.globalId);
        let phoneBidx: Buffer | null = null;
        if (reply.status === 'found' && reply.phone && E164_PHONE_PATTERN.test(reply.phone)) {
          await tx.execute(sql`SAVEPOINT profile_bidx`);
          try {
            phoneBidx = await phoneBlindIndex(deps.crypto, tx, tenantId, reply.phone);
            await tx.execute(sql`RELEASE SAVEPOINT profile_bidx`);
          } catch {
            await tx.execute(sql`ROLLBACK TO SAVEPOINT profile_bidx`);
            await tx.execute(sql`RELEASE SAVEPOINT profile_bidx`);
            usable = false;
            lastError = 'failed';
          }
          if (phoneBidx) await lockProfilePhone(tx, phoneBidx);
        }
        // S15-14b (ADR 0003 M17/M18): g first, so the phone step works on the owner after a merge.
        if (usable && reply.status === 'found' && reply.globalId) {
          await tx.execute(sql`SAVEPOINT profile_global`);
          try {
            const result = await applyGlobalId(tx, {
              globalId: reply.globalId,
              accountId: row.accountId,
              uidOwner: owner.id,
              audit,
            });
            owner.id = result.customerId;
            await tx.execute(sql`RELEASE SAVEPOINT profile_global`);
          } catch {
            await tx.execute(sql`ROLLBACK TO SAVEPOINT profile_global`);
            await tx.execute(sql`RELEASE SAVEPOINT profile_global`);
            usable = false;
            lastError = 'failed';
          }
        }
        if (usable && reply.status === 'found' && reply.phone) {
          if (!phoneBidx) {
            usable = false;
            lastError = 'invalid_phone';
          } else {
            await tx.execute(sql`SAVEPOINT profile_hint`);
            try {
              await linkZaloPhone(tx, {
                accountId: row.accountId,
                phone: reply.phone,
                uidOwner: owner.id,
                bidx: phoneBidx,
              });
              await tx.execute(sql`RELEASE SAVEPOINT profile_hint`);
            } catch {
              await tx.execute(sql`ROLLBACK TO SAVEPOINT profile_hint`);
              await tx.execute(sql`RELEASE SAVEPOINT profile_hint`);
              usable = false;
              lastError = 'failed';
            }
          }
        }
        // The Zalo display name is stored independently of phone/globalId usability; a name that
        // is already set on the customer is kept by the helper.
        if (reply.status === 'found')
          await applyZaloDisplayName(tx, {
            accountId: row.accountId,
            uid: row.uid,
            displayName: reply.displayName,
          });
        // S26-01c: best-effort avatar source; never changes `usable`, quota, backoff or lastError.
        if (reply.status === 'found' && reply.avatarUrl) {
          try {
            await saveAvatar(tx, {
              accountId: row.accountId,
              uid: row.uid,
              avatarUrl: reply.avatarUrl,
            });
          } catch {
            // Swallow only: SQL failures are recovered by the helper's own savepoint.
          }
        }
        if (usable) {
          // Done only once g is known (M17); a phone alone leaves the lookup missing.
          await markProfileLookup(tx, {
            ...row,
            status: reply.status === 'found' && reply.globalId ? 'done' : 'missing',
          });
          return;
        }
      }
      // Our own hourly window refused the call: nothing reached Zalo, so it is not a failed try.
      const limited = lastError === 'rate_limited';
      const attempts = limited ? Math.max(1, row.attempts) : row.attempts + 1;
      const now = (await tx.execute<{ at: string }>(sql`SELECT now()::text AS at`)).rows[0]!.at;
      await markProfileLookup(tx, {
        ...row,
        attempts,
        status: !limited && attempts >= 10 ? 'failed' : 'pending',
        nextAttemptAt: new Date(
          Date.parse(now) +
            (limited ? RATE_LIMITED_WAIT_MS : BACKOFF_MS[Math.min(attempts - 1, 4)]!),
        ),
        lastError,
      });
    });
  }
}
