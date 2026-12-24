import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import {
  E164_PHONE_PATTERN,
  ZALO_PROFILE_BATCH_MAX,
  ZALO_PROFILE_WAIT_MS,
  ZALO_SEND_LIMITS,
  type ZaloProfileReply,
} from '@spamkt/shared';
import type { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { withTenant } from '../../../platform/db/index.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import {
  absorbSyncedStranger,
  applyGlobalId,
  lockGlobalId,
} from '../../customer/customer-global-id.js';
import { phoneBlindIndex } from '../../customer/customer-write.service.js';
import {
  applyZaloDisplayName,
  linkZaloPhone,
  lockProfilePhone,
  markProfileLookup,
  phoneOwner,
} from '../../customer/zalo-profile-link.js';
import { saveProfileAvatarSource } from '../channel-avatar.js';
import { requestZaloProfile, requestZaloProfiles } from './profile-client.js';

const BACKOFF_MS = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000];
const PROFILE_SWEEP_BATCH = ZALO_PROFILE_BATCH_MAX;
const RATE_LIMITED_WAIT_MS = 600_000;
const NOT_CONNECTED_WAIT_MS = 1_800_000;
/** The slots of the contact sweep's stranger lookups (due times are multiples of this): a little
 * longer than the gateway's gap between two profile calls, so that no call is refused. */
export const STRANGER_SLOT_S = ZALO_SEND_LIMITS.profileGapMs / 1000 + 60;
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
  const leaseMs = (Math.max(0, deps.waitMs ?? ZALO_PROFILE_WAIT_MS) + 30_000) * 5;
  const rows = await withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<{
          accountId: string;
          uid: string;
          attempts: number;
          claimedUntil: string;
          lastError: string | null;
        }>(sql`WITH lead AS (
      -- S29-01: one account per run, so its rows go out in one batch call. A row of a batch that
      -- failed travels only with rows that failed as often, in a batch half as large each time: a uid
      -- that breaks the call ends up alone and stops holding the others back.
      SELECT f.channel_account_id, f.attempts, COALESCE(f.last_error LIKE 'failed%', false) AS suspect
      FROM zalo_profile_lookups f
      JOIN channel_accounts fa ON fa.tenant_id = f.tenant_id AND fa.id = f.channel_account_id
      WHERE f.status = 'pending' AND f.next_attempt_at <= now() AND fa.lifecycle = 'active'
      ORDER BY f.next_attempt_at, f.channel_account_id, f.uid LIMIT 1
    ), due AS (
      SELECT l.tenant_id, l.channel_account_id, l.uid FROM zalo_profile_lookups l
      JOIN channel_accounts a ON a.tenant_id = l.tenant_id AND a.id = l.channel_account_id
      JOIN lead ON lead.channel_account_id = l.channel_account_id
        AND lead.suspect = COALESCE(l.last_error LIKE 'failed%', false)
        AND (NOT lead.suspect OR lead.attempts = l.attempts)
      WHERE l.status = 'pending' AND l.next_attempt_at <= now() AND a.lifecycle = 'active'
      ORDER BY l.next_attempt_at, l.channel_account_id, l.uid
      LIMIT (SELECT least(${limit}::int, CASE WHEN suspect
        THEN greatest(1, ${limit}::int >> least(attempts, 6)) ELSE ${limit}::int END) FROM lead)
      FOR UPDATE OF l SKIP LOCKED
    ) UPDATE zalo_profile_lookups l SET next_attempt_at = clock_timestamp() + make_interval(secs => ${leaseMs / 1000}),
        updated_at = now() FROM due
      WHERE l.tenant_id = due.tenant_id AND l.channel_account_id = due.channel_account_id AND l.uid = due.uid
      RETURNING l.channel_account_id AS "accountId", l.uid, l.attempts, l.next_attempt_at::text AS "claimedUntil", l.last_error AS "lastError"`)
      ).rows,
  );
  if (rows.length === 0) return;
  const replyFor = await askProfiles(deps, tenantId, rows);
  // One retry time for the whole batch, so that it stays one call: the account's next stranger slot
  // (it has room for them) when that is near, else after the gateway's gap.
  const retry = await withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<{ limited: string; offline: string }>(sql`SELECT
          COALESCE((SELECT min(next_attempt_at) FROM zalo_profile_lookups
              WHERE channel_account_id = ${rows[0]!.accountId} AND status = 'pending'
                AND next_attempt_at > now()
                AND next_attempt_at <= now() + make_interval(secs => ${STRANGER_SLOT_S})
                AND extract(epoch FROM next_attempt_at) % ${STRANGER_SLOT_S}::int = 0),
            now() + make_interval(secs => ${RATE_LIMITED_WAIT_MS / 1000}))::text AS limited,
          (now() + make_interval(secs => ${NOT_CONNECTED_WAIT_MS / 1000}))::text AS offline`)
      ).rows[0]!,
  );
  let failure: unknown;
  for (const row of rows) {
    const reply = replyFor(row.uid);
    // One row per transaction: a row that fails keeps its claim and must not hold back the rest.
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
              const holder = await phoneOwner(tx, phoneBidx);
              if (
                holder !== null &&
                (await absorbSyncedStranger(tx, {
                  keptId: holder,
                  strangerId: owner.id,
                  accountId: row.accountId,
                  globalId: reply.globalId,
                  audit,
                }))
              )
                owner.id = holder;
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
      // Our own window refused the call, or the account has no session: nothing reached Zalo, so it is
      // not a failed try (an account offline for days must not lose its lookups).
      const limited = lastError === 'rate_limited';
      const unsent = limited || lastError === 'not_connected';
      const attempts = unsent ? Math.max(1, row.attempts) : row.attempts + 1;
      const now = (await tx.execute<{ at: string }>(sql`SELECT now()::text AS at`)).rows[0]!.at;
      await markProfileLookup(tx, {
        ...row,
        attempts,
        status: !unsent && attempts >= 10 ? 'failed' : 'pending',
        nextAttemptAt: unsent
          ? new Date(limited ? retry.limited : retry.offline)
          : new Date(Date.parse(now) + BACKOFF_MS[Math.min(attempts - 1, 4)]!),
        // Without an answer (our refusal, a timeout, a dead session) a suspect row stays suspect.
        lastError:
          row.lastError?.startsWith('failed') && (!reply || reply.status === 'error')
            ? limited
              ? 'failed_rate_limited'
              : 'failed'
            : lastError,
      });
    }).catch((error: unknown) => {
      failure ??= error;
    });
  }
  if (failure !== undefined) throw failure;
}

/** One gateway call for the claimed rows (one account): the answer of each uid. */
async function askProfiles(
  deps: { redis: Redis; waitMs?: number },
  tenantId: string,
  rows: { accountId: string; uid: string }[],
): Promise<(uid: string) => ZaloProfileReply | null> {
  const waitMs = deps.waitMs ?? ZALO_PROFILE_WAIT_MS;
  const channelAccountId = rows[0]!.accountId;
  if (rows.length === 1) {
    const uid = rows[0]!.uid;
    const reply = await requestZaloProfile(deps.redis, { tenantId, channelAccountId, uid }, waitMs);
    return () => reply;
  }
  const uids = rows.map((row) => row.uid);
  const answer = await requestZaloProfiles(
    deps.redis,
    { tenantId, channelAccountId, uids },
    waitMs,
  );
  if (answer?.status !== 'batch') {
    // An error (or silence) is every row's answer.
    const error = answer?.status === 'error' ? answer : null;
    return () => error;
  }
  const byUid = new Map(answer.profiles.map((p) => [p.uid, p.reply]));
  return (uid) => byUid.get(uid) ?? { status: 'missing' };
}
