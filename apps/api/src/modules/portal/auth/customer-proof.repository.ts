// Customer proof codes and tickets (S11-03c; erd.md §18; CLAUDE.md invariants 1, 7, 8). Raw SQL on
// purpose (column grants on customer_verification_*; a Drizzle insert fails with 42501). Every
// statement filters on the tenant of the caller's withTenant as well as RLS. The phone is stored
// only as an envelope plus its blind index, the code only as a keyed digest; neither is ever logged
// or audited. issueCode (called by S11-04/06) and verifyCode share one binding, byte for byte.
import type { KeyObject } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { Sensitive } from '../../../platform/crypto/sensitive.js';
import type { Tx } from '../../../platform/db/index.js';
import type { AuditWriter } from '../../audit/audit-writer.js';
import { phoneBlindIndex } from '../../customer/customer-write.service.js';
import { armCodeScrub } from './code-scrub.job.js';
import { assignTransactionId } from './customer-credentials.repository.js';
import {
  type CustomerCodeBinding,
  codeMatches,
  codePhoneBinding,
  digestCustomerCode,
  newSecretToken,
} from './customer-proof-crypto.js';

const TENANT = sql`current_setting('app.tenant_id')::uuid`;
type Purpose = 'register' | 'reset';
type Source = 'remote' | 'counter';

/** Where the encrypted counter code of a code row is stored (S24-03a): the AAD binding of code_enc. */
export const codeSecretBinding = (id: string): string =>
  `customer_verification_codes.code_enc:${id}`;

/** How long a real findUser result may back a code's lookup_uid (S24-01, migration 0112). */
export const VERIFIED_UID_MAX_AGE_DAYS = 90;

/**
 * `'now'`: a real findUser just returned this uid (stores the DB clock). `{ copyOf }`: the uid is
 * reused from an earlier code, so its original `lookupAt` text (from `findReusableLookup`; a JS
 * Date would lose microseconds) is copied unchanged and the evidence never self-extends.
 */
export type LookupAtInput = 'now' | { readonly copyOf: string };

export interface IssueCodeInput {
  readonly tenantId: string;
  readonly phoneE164: Sensitive<string>;
  readonly purpose: Purpose;
  readonly source: Source;
  /** Six digits; only its keyed digest is stored. */
  readonly code: string;
  readonly issuedBy?: string;
  readonly senderChannelAccountId?: string;
  readonly lookupUid?: string;
  readonly lookupGlobalId?: string;
  /** Omitted: lookup_at stays NULL (never reusable); only remote codes may set it. */
  readonly lookupAt?: LookupAtInput;
  readonly customerAccountId?: string;
  readonly customerId?: string;
  /** Minutes the code lives; default 5 for remote and 15 for counter. A remote code is always 5. */
  readonly lifetimeMinutes?: 5 | 15;
  /** Counter codes only: also store the code encrypted (`code_enc`) for the audited reveal. */
  readonly retainCode?: boolean;
}

/**
 * Stores a new live code of (phone, purpose, source) and invalidates the previous live one, in the
 * caller's transaction. Returns the code id. Remote codes live 5 minutes, counter codes 15; resend
 * is allowed after 60 seconds.
 */
export async function issueCode(
  tx: Tx,
  crypto: CryptoService,
  key: KeyObject,
  i: IssueCodeInput,
): Promise<string> {
  const minutes = i.lifetimeMinutes ?? (i.source === 'remote' ? 5 : 15);
  if (i.retainCode === true && i.source !== 'counter')
    throw new TypeError('retainCode: counter only');
  if (i.source === 'remote' && minutes !== 5) throw new TypeError('a remote code lives 5 minutes');
  const e164 = i.phoneE164.reveal();
  const bidx = await phoneBlindIndex(crypto, tx, i.tenantId, e164);
  await tx.execute(sql`UPDATE customer_verification_codes
       SET invalidated_at = now(), updated_at = now()
     WHERE tenant_id = ${TENANT} AND phone_bidx = ${bidx} AND purpose = ${i.purpose}
       AND source = ${i.source} AND consumed_at IS NULL AND invalidated_at IS NULL`);
  const id = uuidv7();
  const bytes = Buffer.from(e164);
  const enc = await crypto.encrypt(tx, i.tenantId, codePhoneBinding(id), new Sensitive(bytes));
  bytes.fill(0);
  const digest = digestCustomerCode(
    key,
    {
      tenantId: i.tenantId,
      codeId: id,
      purpose: i.purpose,
      source: i.source,
      phoneBidxHex: bidx.toString('hex'),
      ...(i.senderChannelAccountId === undefined
        ? {}
        : { senderChannelAccountId: i.senderChannelAccountId }),
      ...(i.lookupUid === undefined ? {} : { lookupUid: i.lookupUid }),
      ...(i.lookupGlobalId === undefined ? {} : { lookupGlobalId: i.lookupGlobalId }),
      ...(i.customerAccountId === undefined ? {} : { customerAccountId: i.customerAccountId }),
      ...(i.customerId === undefined ? {} : { customerId: i.customerId }),
      ...(i.issuedBy === undefined ? {} : { issuedBy: i.issuedBy }),
    },
    i.code,
  );
  const lifetime = `${minutes} minutes`;
  let codeEnc: Buffer | undefined;
  if (i.retainCode === true) {
    const raw = Buffer.from(i.code);
    codeEnc = await crypto.encrypt(tx, i.tenantId, codeSecretBinding(id), new Sensitive(raw));
    raw.fill(0);
  }
  const lookupAt =
    i.lookupAt === undefined
      ? sql`NULL`
      : i.lookupAt === 'now'
        ? sql`now()`
        : sql`${i.lookupAt.copyOf}::timestamptz`;
  await tx.execute(sql`INSERT INTO customer_verification_codes
    (id, tenant_id, phone_enc, phone_bidx, key_version, purpose, source, issued_by,
     sender_channel_account_id, lookup_uid, lookup_global_id, customer_account_id, customer_id,
     code_digest, digest_key_version, expires_at, resend_after, lookup_at, code_enc)
    VALUES (${id}::uuid, ${i.tenantId}::uuid, ${enc}, ${bidx}, 1, ${i.purpose}, ${i.source},
      ${i.issuedBy ?? null}::uuid, ${i.senderChannelAccountId ?? null}::uuid,
      ${i.lookupUid ?? null}, ${i.lookupGlobalId ?? null}, ${i.customerAccountId ?? null}::uuid,
      ${i.customerId ?? null}::uuid, ${digest}, 1, now() + ${lifetime}::interval,
      now() + interval '60 seconds', ${lookupAt}, ${codeEnc ?? null}::bytea)`);
  if (codeEnc !== undefined) await armCodeScrub(tx, i.tenantId, id);
  return id;
}

export type RetainedCode = { id: string; code: string; expiresAt: Date };

/**
 * The retained counter code of one customer's live code row (S24-03a). undefined: no such counter
 * code for this customer in this tenant. 'gone': consumed, invalidated, expired or already scrubbed.
 * Never logs or audits the code; the caller audits the reveal.
 */
export async function readRetainedCode(
  tx: Tx,
  crypto: CryptoService,
  tenantId: string,
  customerId: string,
  codeId: string,
): Promise<RetainedCode | 'gone' | undefined> {
  const { rows } = await tx.execute<{
    code_enc: Buffer | null;
    expires_at: Date | string;
    live: boolean;
    open: boolean;
  }>(sql`SELECT code_enc, expires_at, expires_at > now() AS live,
           (consumed_at IS NULL AND invalidated_at IS NULL) AS open
      FROM customer_verification_codes
     WHERE tenant_id = ${TENANT} AND id = ${codeId}::uuid AND customer_id = ${customerId}::uuid
       AND source = 'counter'`);
  const row = rows[0];
  if (row === undefined) return undefined;
  if (!row.open || !row.live || row.code_enc === null) return 'gone';
  const secret = await crypto.decrypt(tx, tenantId, codeSecretBinding(codeId), row.code_enc);
  const buf = secret.reveal();
  const code = buf.toString('utf8');
  buf.fill(0);
  if (!/^\d{6}$/.test(code)) throw new Error('PORTAL_CODE_CORRUPT');
  const expiresAt = row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at);
  return { id: codeId, code, expiresAt };
}

/**
 * True while a `remote` code of (phone, purpose) is live and its resend window is still closed: the
 * dispatcher then sends nothing (one code per 60 seconds, whatever the caller does).
 */
export async function remoteResendBlocked(
  tx: Tx,
  phoneBidx: Buffer,
  purpose: Purpose,
): Promise<boolean> {
  const { rows } = await tx.execute(sql`SELECT 1 FROM customer_verification_codes
     WHERE tenant_id = ${TENANT} AND phone_bidx = ${phoneBidx} AND purpose = ${purpose}
       AND source = 'remote' AND consumed_at IS NULL AND invalidated_at IS NULL
       AND expires_at > now() AND resend_after > now()
     LIMIT 1`);
  return rows.length > 0;
}

export interface ReusableLookup {
  readonly uid: string;
  readonly globalId: string | null;
  /** Original `lookup_at` as Postgres text (microseconds kept); pass back as `{ copyOf }`. */
  readonly lookupAt: string;
}

/**
 * The uid evidence of the newest code of (phone, sender), if it can back a new code without a new
 * findUser: that newest code (any purpose) was consumed, carries a `lookup_at` younger than 90 days,
 * and every code of the same (phone, sender) created in the last 90 days has the same uid. DB clock
 * only. A newer unconsumed/invalidated code, a NULL `lookup_at` or a second uid yields undefined.
 */
export async function findReusableLookup(
  tx: Tx,
  phoneBidx: Buffer,
  sender: string,
): Promise<ReusableLookup | undefined> {
  const { rows } = await tx.execute<{
    uid: string;
    globalId: string | null;
    lookupAt: string;
  }>(sql`WITH latest AS (
      SELECT lookup_uid, lookup_global_id, lookup_at, consumed_at FROM customer_verification_codes
       WHERE tenant_id = ${TENANT} AND phone_bidx = ${phoneBidx}
         AND sender_channel_account_id = ${sender}::uuid
       ORDER BY created_at DESC, id DESC LIMIT 1),
    span AS (
      SELECT count(DISTINCT lookup_uid) AS uids FROM customer_verification_codes
       WHERE tenant_id = ${TENANT} AND phone_bidx = ${phoneBidx}
         AND sender_channel_account_id = ${sender}::uuid
         AND created_at >= now() - (${VERIFIED_UID_MAX_AGE_DAYS}::int * interval '1 day'))
    SELECT l.lookup_uid AS uid, l.lookup_global_id AS "globalId", l.lookup_at::text AS "lookupAt"
      FROM latest l, span s
     WHERE l.consumed_at IS NOT NULL AND l.lookup_at IS NOT NULL
       AND l.lookup_at >= now() - (${VERIFIED_UID_MAX_AGE_DAYS}::int * interval '1 day')
       AND s.uids = 1`);
  const row = rows[0];
  return row === undefined
    ? undefined
    : { uid: row.uid, globalId: row.globalId, lookupAt: row.lookupAt };
}

/** Serialises the issuers of one (tenant, purpose, phone) until the end of the transaction. */
export async function lockCodeIdentity(
  tx: Tx,
  tenantId: string,
  phoneBidx: Buffer,
  purpose: Purpose,
): Promise<void> {
  const key = `portal_code:${tenantId}:${purpose}:${phoneBidx.toString('hex')}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** Invalidates one live code; true when this call did it. */
export async function invalidateCodeById(tx: Tx, codeId: string): Promise<boolean> {
  const { rows } = await tx.execute(sql`UPDATE customer_verification_codes
       SET invalidated_at = now(), updated_at = now()
     WHERE tenant_id = ${TENANT} AND id = ${codeId}::uuid
       AND consumed_at IS NULL AND invalidated_at IS NULL
     RETURNING id`);
  return rows.length === 1;
}

/** The customer account of the phone in this tenant, if any. */
export async function findAccountIdByPhone(tx: Tx, phoneBidx: Buffer): Promise<string | undefined> {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT id FROM customer_accounts
     WHERE tenant_id = ${TENANT} AND phone_bidx = ${phoneBidx}`);
  return rows[0]?.id;
}

export interface VerifyCodeInput {
  readonly tenantId: string;
  readonly phoneBidx: Buffer;
  readonly purpose: Purpose;
  readonly code: string;
  readonly key: KeyObject;
  readonly audit: AuditWriter;
}

type CandidateRow = {
  id: string;
  source: Source;
  issued_by: string | null;
  sender_channel_account_id: string | null;
  lookup_uid: string | null;
  lookup_global_id: string | null;
  customer_account_id: string | null;
  customer_id: string | null;
  code_digest: Buffer;
};

const optional = <K extends string>(name: K, value: string | null) =>
  (value === null ? {} : { [name]: value }) as { [P in K]?: string };

function bindingOf(row: CandidateRow, i: VerifyCodeInput): CustomerCodeBinding {
  return {
    tenantId: i.tenantId,
    codeId: row.id,
    purpose: i.purpose,
    source: row.source,
    phoneBidxHex: i.phoneBidx.toString('hex'),
    ...optional('senderChannelAccountId', row.sender_channel_account_id),
    ...optional('lookupUid', row.lookup_uid),
    ...optional('lookupGlobalId', row.lookup_global_id),
    ...optional('customerAccountId', row.customer_account_id),
    ...optional('customerId', row.customer_id),
    ...optional('issuedBy', row.issued_by),
  };
}

const NO_CODE_ID = '00000000-0000-0000-0000-000000000000';

/**
 * The write shape of a refused verify that has no candidate row (unknown phone, no phone index
 * yet, nothing live). A wrong code on a live code assigns a transaction id and updates a row, so
 * its COMMIT waits for the WAL flush. Postgres waits only when the transaction has an xid AND wrote
 * WAL; an UPDATE matching 0 rows writes none, so it would commit measurably faster and tell an
 * attacker that no live code exists. So this path assigns the xid, runs the same UPDATE aimed at
 * the nil id (matches no row; tenant filter and RLS kept, no counter written) and emits a
 * transactional WAL message with a constant prefix and no data, forcing the flush wait.
 */
export async function refuseWithoutCandidates(tx: Tx): Promise<void> {
  await assignTransactionId(tx);
  await tx.execute(sql`UPDATE customer_verification_codes
       SET failed_count = failed_count + 1, updated_at = now()
     WHERE tenant_id = ${TENANT} AND id = ${NO_CODE_ID}::uuid
       AND consumed_at IS NULL AND invalidated_at IS NULL
     RETURNING id, source, invalidated_at`);
  await tx.execute(sql`SELECT pg_logical_emit_message(true, 'portal_verify', '')`);
}

/**
 * Consumes the live code that matches and issues a one-time ticket, or returns undefined. A wrong
 * code counts one failure on every live candidate of (phone, purpose) and the caller must RETURN
 * (not throw) so the counter commits; the fifth failure invalidates the code (trigger) and is
 * audited. Candidates are row-locked, so two concurrent verifies of one code yield one ticket.
 */
export async function verifyCode(
  tx: Tx,
  i: VerifyCodeInput,
): Promise<{ ticket: string; expiresAt: Date } | undefined> {
  const { rows } = await tx.execute<CandidateRow>(sql`
    SELECT id, source, issued_by, sender_channel_account_id, lookup_uid, lookup_global_id,
           customer_account_id, customer_id, code_digest
      FROM customer_verification_codes
     WHERE tenant_id = ${TENANT} AND phone_bidx = ${i.phoneBidx} AND purpose = ${i.purpose}
       AND consumed_at IS NULL AND invalidated_at IS NULL AND expires_at > now()
     ORDER BY id FOR UPDATE`);
  const hit = rows.find((row) => codeMatches(i.key, bindingOf(row, i), i.code, row.code_digest));
  if (hit !== undefined) {
    const consumed = await tx.execute<{ id: string }>(sql`UPDATE customer_verification_codes
         SET consumed_at = now(), updated_at = now()
       WHERE tenant_id = ${TENANT} AND id = ${hit.id}::uuid AND consumed_at IS NULL
         AND invalidated_at IS NULL AND expires_at > now()
       RETURNING id`);
    if (consumed.rows.length === 1) {
      const { token, digest } = newSecretToken();
      const made = await tx.execute<{ expires_at: Date | string }>(sql`
        INSERT INTO customer_verification_tickets
          (id, tenant_id, verification_code_id, purpose, phone_bidx, token_digest, expires_at)
        VALUES (${uuidv7()}::uuid, ${TENANT}, ${hit.id}::uuid, ${i.purpose}, ${i.phoneBidx},
          ${digest}, now() + interval '10 minutes')
        RETURNING expires_at`);
      await i.audit.record(tx, {
        action: 'portal.proof_consumed',
        actor: { kind: 'anonymous' },
        objectId: hit.id,
        after: { purpose: i.purpose, source: hit.source },
      });
      const expires = made.rows[0]!.expires_at;
      return { ticket: token, expiresAt: expires instanceof Date ? expires : new Date(expires) };
    }
  }
  if (rows.length === 0) {
    await refuseWithoutCandidates(tx);
    return undefined;
  }
  const failed = await tx.execute<{
    id: string;
    source: Source;
    invalidated_at: Date | string | null;
  }>(sql`UPDATE customer_verification_codes
       SET failed_count = failed_count + 1, updated_at = now()
     WHERE tenant_id = ${TENANT}
       AND id IN (${sql.join(
         rows.map((row) => sql`${row.id}::uuid`),
         sql`, `,
       )})
       AND consumed_at IS NULL AND invalidated_at IS NULL
     RETURNING id, source, invalidated_at`);
  for (const row of failed.rows) {
    if (row.invalidated_at === null) continue;
    await i.audit.record(tx, {
      action: 'portal.proof_invalidated',
      actor: { kind: 'anonymous' },
      objectId: row.id,
      after: { purpose: i.purpose, source: row.source },
    });
  }
  return undefined;
}

/**
 * Read-only check that a ticket of `purpose` is still usable (live, unused, not invalidated, this
 * tenant). It mutates nothing, so the caller can refuse junk before any limiter counter or hash slot
 * is spent.
 */
export async function peekTicket(tx: Tx, digest: Buffer, purpose: Purpose): Promise<boolean> {
  const { rows } = await tx.execute(sql`SELECT 1 FROM customer_verification_tickets
     WHERE tenant_id = ${TENANT} AND token_digest = ${digest} AND purpose = ${purpose}
       AND consumed_at IS NULL AND invalidated_at IS NULL AND expires_at > now()
     LIMIT 1`);
  return rows.length > 0;
}

export const peekResetTicket = (tx: Tx, digest: Buffer): Promise<boolean> =>
  peekTicket(tx, digest, 'reset');

export interface RegisterProofRow {
  readonly codeId: string;
  readonly phoneBidx: Buffer;
  readonly source: Source;
  readonly senderChannelAccountId: string | null;
  readonly lookupUid: string | null;
  readonly lookupGlobalId: string | null;
  readonly customerId: string | null;
  readonly phoneEnc: Buffer;
}

/**
 * The live `register` ticket by its digest joined to the code it proves, or undefined (unknown,
 * used, expired, invalidated, another purpose or tenant). Takes no row lock: the guarded UPDATE of
 * consumeRegisterTicket is the arbiter between two concurrent registers.
 */
export async function readRegisterProof(
  tx: Tx,
  digest: Buffer,
): Promise<RegisterProofRow | undefined> {
  const { rows } = await tx.execute<{
    code_id: string;
    phone_bidx: Buffer;
    source: Source;
    sender_channel_account_id: string | null;
    lookup_uid: string | null;
    lookup_global_id: string | null;
    customer_id: string | null;
    phone_enc: Buffer;
  }>(sql`SELECT c.id AS code_id, c.phone_bidx, c.source, c.sender_channel_account_id, c.lookup_uid,
           c.lookup_global_id, c.customer_id, c.phone_enc
      FROM customer_verification_tickets AS t
      JOIN customer_verification_codes AS c
        ON (c.tenant_id, c.id) = (t.tenant_id, t.verification_code_id)
     WHERE t.tenant_id = ${TENANT} AND t.token_digest = ${digest} AND t.purpose = 'register'
       AND t.consumed_at IS NULL AND t.invalidated_at IS NULL AND t.expires_at > now()`);
  const row = rows[0];
  return row === undefined
    ? undefined
    : {
        codeId: row.code_id,
        phoneBidx: row.phone_bidx,
        source: row.source,
        senderChannelAccountId: row.sender_channel_account_id,
        lookupUid: row.lookup_uid,
        lookupGlobalId: row.lookup_global_id,
        customerId: row.customer_id,
        phoneEnc: row.phone_enc,
      };
}

/**
 * True when a register ticket was invalidated (not used, not expired) and its phone now has an
 * account: a same-phone register won meanwhile. Call only after peekTicket accepted the ticket in
 * the same request, so a ticket already superseded on arrival stays PORTAL_PROOF_INVALID.
 */
export async function registerTicketSuperseded(tx: Tx, digest: Buffer): Promise<boolean> {
  const { rows } = await tx.execute(sql`SELECT 1 FROM customer_verification_tickets AS t
     WHERE t.tenant_id = ${TENANT} AND t.token_digest = ${digest} AND t.purpose = 'register'
       AND t.consumed_at IS NULL AND t.invalidated_at IS NOT NULL AND t.expires_at > now()
       AND EXISTS (SELECT 1 FROM customer_accounts AS a
         WHERE a.tenant_id = t.tenant_id AND a.phone_bidx = t.phone_bidx)`);
  return rows.length > 0;
}

/**
 * Consumes a live `register` ticket by the digest of its secret: false when it is unknown, used,
 * expired, invalidated, of another purpose or tenant. The single guarded UPDATE is the race
 * arbiter. Other live register codes and tickets of the same phone are invalidated, so an older
 * proof cannot register again.
 */
export async function consumeRegisterTicket(tx: Tx, digest: Buffer): Promise<boolean> {
  const { rows } = await tx.execute<{ id: string; phone_bidx: Buffer }>(
    sql`UPDATE customer_verification_tickets
       SET consumed_at = now(), updated_at = now()
     WHERE tenant_id = ${TENANT} AND token_digest = ${digest} AND purpose = 'register'
       AND consumed_at IS NULL AND invalidated_at IS NULL AND expires_at > now()
     RETURNING id, phone_bidx`,
  );
  const ticket = rows[0];
  if (ticket === undefined) return false;
  await tx.execute(sql`UPDATE customer_verification_codes
       SET invalidated_at = now(), updated_at = now()
     WHERE tenant_id = ${TENANT} AND phone_bidx = ${ticket.phone_bidx} AND purpose = 'register'
       AND consumed_at IS NULL AND invalidated_at IS NULL`);
  await tx.execute(sql`UPDATE customer_verification_tickets
       SET invalidated_at = now(), updated_at = now()
     WHERE tenant_id = ${TENANT} AND phone_bidx = ${ticket.phone_bidx} AND purpose = 'register'
       AND consumed_at IS NULL AND invalidated_at IS NULL AND id <> ${ticket.id}::uuid`);
  return true;
}

/**
 * Consumes a live `reset` ticket by the digest of its secret and returns the account it proves, or
 * undefined (unknown, expired, used, invalidated, another purpose or tenant: one answer). The single
 * guarded UPDATE is the race arbiter: two concurrent resets of one ticket yield one winner. Other
 * pending reset proofs of the same phone are invalidated so an older code cannot reset again.
 */
export async function consumeResetTicket(
  tx: Tx,
  digest: Buffer,
): Promise<{ accountId: string } | undefined> {
  const { rows } = await tx.execute<{
    id: string;
    verification_code_id: string;
    phone_bidx: Buffer;
  }>(sql`UPDATE customer_verification_tickets
       SET consumed_at = now(), updated_at = now()
     WHERE tenant_id = ${TENANT} AND token_digest = ${digest} AND purpose = 'reset'
       AND consumed_at IS NULL AND invalidated_at IS NULL AND expires_at > now()
     RETURNING id, verification_code_id, phone_bidx`);
  const ticket = rows[0];
  if (ticket === undefined) return undefined;
  const account = await tx.execute<{ customer_account_id: string | null }>(sql`
    SELECT customer_account_id FROM customer_verification_codes
     WHERE tenant_id = ${TENANT} AND id = ${ticket.verification_code_id}::uuid`);
  const accountId = account.rows[0]?.customer_account_id;
  if (accountId === null || accountId === undefined) return undefined;
  await tx.execute(sql`UPDATE customer_verification_codes
       SET invalidated_at = now(), updated_at = now()
     WHERE tenant_id = ${TENANT} AND phone_bidx = ${ticket.phone_bidx} AND purpose = 'reset'
       AND consumed_at IS NULL AND invalidated_at IS NULL`);
  await tx.execute(sql`UPDATE customer_verification_tickets
       SET invalidated_at = now(), updated_at = now()
     WHERE tenant_id = ${TENANT} AND phone_bidx = ${ticket.phone_bidx} AND purpose = 'reset'
       AND consumed_at IS NULL AND invalidated_at IS NULL AND id <> ${ticket.id}::uuid`);
  return { accountId };
}
