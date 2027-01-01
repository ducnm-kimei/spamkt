// The gateway's only SQL boundary: spa_gateway, fixed queries, tenant transactions under RLS.
import pg from 'pg';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { StoredDek } from '@spamkt/shared/crypto';
import type { ContactGroup, ContactUser } from '../channel/contacts.js';
import { scopeId, type GatewayDbConfig } from '../config.js';

const listedSchema = z.object({
  tenant_id: scopeId,
  channel_account_id: scopeId,
  desired_state: z.enum(['running', 'stopped'] as const),
});
export interface ListedAccount {
  tenantId: string;
  channelAccountId: string;
  desiredState: 'running' | 'stopped';
}
type ContactRow = ContactUser | ContactGroup;
export interface TenantQueries {
  clearSession?(id: string): Promise<void>;
  readSession(id: string): Promise<{
    sessionEnc: Buffer | null;
    sessionKeyVersion: number | null;
    selfUid: string | null;
  } | null>;
  writeSession(
    id: string,
    enc: Buffer,
    keyVersion: number,
    selfUid: string,
    displayName: string | null,
  ): Promise<number>;
  readIdentity(id: string): Promise<{ selfUid: string | null; lifecycle: string } | null>;
  latestDek(): Promise<StoredDek | null>;
  dekVersion(version: number): Promise<StoredDek | null>;
  lastContactSync(accountId: string): Promise<Date | null>;
  upsertContacts(accountId: string, syncAt: Date, rows: readonly ContactRow[]): Promise<number>;
  markContactsGone(
    accountId: string,
    kind: 'user' | 'group',
    syncAt: Date,
    friendsOnly?: boolean,
  ): Promise<number>;
  /**
   * S26-01: best-effort avatar source URLs, inside a savepoint. Returns the rows written, or null
   * when the avatar statements failed (the savepoint is rolled back and the outer transaction,
   * with the contacts written before, stays usable).
   */
  syncAvatars(accountId: string, rows: readonly AvatarRow[]): Promise<number | null>;
  groupsToPull(accountId: string, limit: number): Promise<GroupToPull[]>;
  markHistoryPulled(id: string, at: Date): Promise<number>;
}
export interface AvatarRow {
  kind: 'user' | 'group';
  externalId: string;
  avatarUrl: string | null;
}
/** S15-15d: a group whose history was never pulled (its row id and Zalo group id). */
export interface GroupToPull {
  id: string;
  externalId: string;
}
export const MAX_GROUPS_TO_PULL = 100;
export const MAX_CONTACT_UPSERT = 500;
export class GatewayDbError extends Error {
  constructor(
    readonly code: 'DB_FAILED' | 'TENANT_ID_INVALID' | 'ACCOUNTS_INVALID' | 'ACCOUNT_IN_USE',
  ) {
    super(code);
  }
}
export type GatewayDb = ReturnType<typeof createGatewayDb>;
const tenantFilter = "tenant_id = current_setting('app.tenant_id')::uuid";
const dekColumns =
  'key_version AS "keyVersion", wrapped_dek_enc AS "wrappedDek", master_key_version AS "masterKeyVersion", master_key_kcv AS "masterKeyKcv", dek_kcv AS "dekKcv"';
const readSessionSql = `SELECT session_enc AS "sessionEnc", session_key_version AS "sessionKeyVersion", self_uid AS "selfUid" FROM channel_accounts WHERE id = $1 AND lifecycle = 'active' AND ${tenantFilter}`;
// spa_gateway may write `display_name` but not read it (column privileges), so "keep the stored name when none
// was reported" is a separate statement without that column, not COALESCE($5, display_name).
const writeSessionTail = `updated_at = now() WHERE id = $1 AND lifecycle = 'active' AND (self_uid IS NULL OR self_uid = $4) AND ${tenantFilter}`;
const writeSessionSql = `UPDATE channel_accounts SET session_enc = $2, session_key_version = $3, self_uid = COALESCE(self_uid, $4), display_name = $5, ${writeSessionTail}`;
const writeSessionKeepNameSql = `UPDATE channel_accounts SET session_enc = $2, session_key_version = $3, self_uid = COALESCE(self_uid, $4), ${writeSessionTail}`;
const dekSql = `SELECT ${dekColumns} FROM tenant_encryption_keys WHERE ${tenantFilter}`;
// Only the columns spa_gateway holds (migration 0099); no customer or exclusion writes.
const lastContactSyncSql = `SELECT max(last_synced_at) AS "last" FROM channel_contacts WHERE channel_account_id = $1 AND ${tenantFilter}`;
// EXCLUDED also needs SELECT privileges: write-only values come from the input, matched by its id.
// S29-01: alias_known distinguishes an alias-list answer of none (clear the stored alias) from an
// unavailable alias list (keep the stored alias).
// Before the upsert, while the old values are still there: updated_at moves only when something the
// alias sweep reads changes. spa_gateway cannot SELECT updated_at, so the upsert cannot keep it itself.
const touchContactsSql = `UPDATE channel_contacts c SET updated_at = now()
FROM unnest($2::text[], $3::text[], $4::text[], $5::boolean[], $6::text[], $7::boolean[]) AS r(kind, external_id, global_id, is_friend, alias_name, alias_known)
WHERE c.channel_account_id = $1 AND c.kind = r.kind AND c.external_id = r.external_id AND c.tenant_id = current_setting('app.tenant_id')::uuid
AND (c.gone_at IS NOT NULL OR (r.alias_known AND r.alias_name IS DISTINCT FROM c.alias_name) OR COALESCE(r.global_id, c.global_id) IS DISTINCT FROM c.global_id OR r.is_friend IS DISTINCT FROM c.is_friend)`;
// A sync without a phone keeps the stored one; phone_changed_at tells the API's sweep it is new.
const upsertContactsSql = `WITH contacts AS (
SELECT * FROM unnest($3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[], $8::boolean[], $9::integer[], $10::text[], $11::boolean[], $12::text[], $13::smallint[]) AS r(id, kind, external_id, display_name, global_id, is_friend, member_count, alias_name, alias_known, phone, account_status)
) INSERT INTO channel_contacts (tenant_id, id, channel_account_id, kind, external_id, display_name, alias_name, global_id, is_friend, member_count, last_synced_at, alias_changed_at, phone, phone_changed_at, account_status)
SELECT current_setting('app.tenant_id')::uuid, r.id, $1::uuid, r.kind, r.external_id, r.display_name, r.alias_name, r.global_id, r.is_friend, r.member_count, $2::timestamptz, CASE WHEN r.alias_name IS NOT NULL THEN $2::timestamptz END, r.phone, CASE WHEN r.phone IS NOT NULL THEN $2::timestamptz END, r.account_status
FROM contacts r WHERE true
ON CONFLICT (tenant_id, channel_account_id, kind, external_id) DO UPDATE SET display_name = (SELECT display_name FROM contacts WHERE id = EXCLUDED.id), alias_name = CASE WHEN (SELECT alias_known FROM contacts WHERE id = EXCLUDED.id) THEN EXCLUDED.alias_name ELSE channel_contacts.alias_name END, alias_changed_at = CASE WHEN (SELECT alias_known FROM contacts WHERE id = EXCLUDED.id) AND EXCLUDED.alias_name IS DISTINCT FROM channel_contacts.alias_name THEN EXCLUDED.last_synced_at ELSE channel_contacts.alias_changed_at END, global_id = COALESCE(EXCLUDED.global_id, channel_contacts.global_id), is_friend = EXCLUDED.is_friend, member_count = (SELECT member_count FROM contacts WHERE id = EXCLUDED.id), phone = COALESCE(EXCLUDED.phone, channel_contacts.phone), phone_changed_at = CASE WHEN EXCLUDED.phone IS NOT NULL AND EXCLUDED.phone IS DISTINCT FROM channel_contacts.phone THEN EXCLUDED.last_synced_at ELSE channel_contacts.phone_changed_at END, account_status = COALESCE(EXCLUDED.account_status, channel_contacts.account_status), last_synced_at = EXCLUDED.last_synced_at, gone_at = NULL`;
const markContactsGoneSql = `UPDATE channel_contacts SET gone_at = $3, is_friend = CASE WHEN kind = 'user' THEN false END, updated_at = now() WHERE channel_account_id = $1 AND kind = $2 AND last_synced_at < $3 AND gone_at IS NULL AND (NOT $4::boolean OR is_friend) AND ${tenantFilter}`;
// S15-15d: once per group; excluded, gone and already pulled groups are never pulled. A random pick
// per run: every resync rewrites updated_at/last_synced_at of all groups (no stored order can
// remember a failed pull, and in-memory state dies with each restart), so random() gives every
// pending group the same chance and a group that always fails cannot permanently starve the rest.
const groupsToPullSql = `SELECT id, external_id AS "externalId" FROM channel_contacts WHERE channel_account_id = $1 AND kind = 'group' AND history_pulled_at IS NULL AND excluded_at IS NULL AND gone_at IS NULL AND ${tenantFilter} ORDER BY random() LIMIT $2`;
const markHistoryPulledSql = `UPDATE channel_contacts SET history_pulled_at = $2, updated_at = now() WHERE id = $1 AND kind = 'group' AND history_pulled_at IS NULL AND ${tenantFilter}`;
// S26-01: only the grants of migration 0118 (SELECT/INSERT six identity columns, UPDATE source_url and
// updated_at). A changed URL fires the BEFORE UPDATE OF source_url trigger that resets the fetch state; an
// unchanged one is skipped by the WHERE, so a resync writes nothing. A null URL never inserts a row.
const upsertAvatarsSql = `INSERT INTO channel_avatars (tenant_id, id, channel_account_id, kind, external_id, source_url)
SELECT current_setting('app.tenant_id')::uuid, r.id, $1::uuid, r.kind, r.external_id, r.url
FROM unnest($2::uuid[], $3::text[], $4::text[], $5::text[]) AS r(id, kind, external_id, url) WHERE true
ON CONFLICT (tenant_id, channel_account_id, kind, external_id) DO UPDATE SET source_url = EXCLUDED.source_url, updated_at = now() WHERE channel_avatars.source_url IS DISTINCT FROM EXCLUDED.source_url`;
const clearAvatarsSql = `UPDATE channel_avatars a SET source_url = NULL, updated_at = now()
FROM unnest($2::text[], $3::text[]) AS r(kind, external_id)
WHERE a.channel_account_id = $1 AND a.kind = r.kind AND a.external_id = r.external_id AND a.source_url IS NOT NULL AND a.tenant_id = current_setting('app.tenant_id')::uuid`;
export const CONTACT_SQL = [
  lastContactSyncSql,
  touchContactsSql,
  upsertContactsSql,
  markContactsGoneSql,
  upsertAvatarsSql,
  clearAvatarsSql,
] as const;
export const GROUP_HISTORY_SQL = [groupsToPullSql, markHistoryPulledSql] as const;

// Bound pool acquisition and both client/server query waits; idle transactions cannot pin a client.
export const DB_CONNECT_TIMEOUT_MS = 5_000;
export const DB_STATEMENT_TIMEOUT_MS = 5_000;
export const DB_QUERY_TIMEOUT_MS = 6_000;
export const DB_IDLE_TRANSACTION_TIMEOUT_MS = 10_000;

export function createGatewayDb(config: GatewayDbConfig, o: { application_name?: string } = {}) {
  const pool = new pg.Pool({
    ...config,
    connectionTimeoutMillis: DB_CONNECT_TIMEOUT_MS,
    query_timeout: DB_QUERY_TIMEOUT_MS,
    statement_timeout: DB_STATEMENT_TIMEOUT_MS,
    idle_in_transaction_session_timeout: DB_IDLE_TRANSACTION_TIMEOUT_MS,
    password: config.password,
    application_name: o.application_name ?? 'zalo-gateway',
  });
  pool.on('error', () => undefined); // idle socket errors contain driver details; next query reports DB_FAILED
  return {
    async listAccounts(): Promise<ListedAccount[]> {
      try {
        const result = await pool.query(
          'SELECT tenant_id, channel_account_id, desired_state FROM public.gateway_list_channel_accounts()',
        );
        const parsed = z.array(listedSchema).safeParse(result.rows);
        if (!parsed.success) throw new GatewayDbError('ACCOUNTS_INVALID');
        return parsed.data.map((r) => ({
          tenantId: r.tenant_id,
          channelAccountId: r.channel_account_id,
          desiredState: r.desired_state,
        }));
      } catch (error) {
        throw error instanceof GatewayDbError ? error : new GatewayDbError('DB_FAILED');
      }
    },
    async withTenant<T>(tenantId: string, fn: (q: TenantQueries) => Promise<T>): Promise<T> {
      const parsed = scopeId.safeParse(tenantId);
      if (!parsed.success) throw new GatewayDbError('TENANT_ID_INVALID');
      const client = await pool.connect().catch(() => {
        throw new GatewayDbError('DB_FAILED');
      });
      const query = async (text: string, params?: unknown[]) => {
        try {
          return await client.query(text, params);
        } catch (error) {
          const e = error as { code?: unknown; constraint?: unknown } | null;
          if (
            (text === writeSessionSql || text === writeSessionKeepNameSql) &&
            e?.code === '23505' &&
            e.constraint === 'channel_accounts_active_self_uid_key'
          )
            throw new GatewayDbError('ACCOUNT_IN_USE');
          throw new GatewayDbError('DB_FAILED');
        }
      };
      const first = async <T>(text: string, params?: unknown[]): Promise<T | null> =>
        (await query(text, params)).rows[0] ?? null;
      try {
        await query('BEGIN');
        await query("SELECT set_config('app.tenant_id', $1, true)", [parsed.data]);
        const q: TenantQueries = {
          clearSession: async (id) => {
            await query(
              `UPDATE channel_accounts SET session_enc = NULL, session_key_version = NULL, updated_at = now() WHERE id = $1 AND lifecycle = 'active' AND ${tenantFilter}`,
              [id],
            );
          },
          readSession: (id) => first(readSessionSql, [id]),
          writeSession: async (id, enc, version, selfUid, displayName) =>
            (displayName === null
              ? await query(writeSessionKeepNameSql, [id, enc, version, selfUid])
              : await query(writeSessionSql, [id, enc, version, selfUid, displayName])
            ).rowCount ?? 0,
          readIdentity: (id) =>
            first(
              `SELECT self_uid AS "selfUid", lifecycle FROM channel_accounts WHERE id = $1 AND ${tenantFilter}`,
              [id],
            ),
          latestDek: () => first(`${dekSql} ORDER BY key_version DESC LIMIT 1`),
          dekVersion: (v) => first(`${dekSql} AND key_version = $1`, [v]),
          lastContactSync: async (id) =>
            (await first<{ last: Date | null }>(lastContactSyncSql, [id]))?.last ?? null,
          upsertContacts: async (id, syncAt, rows) => {
            if (rows.length > MAX_CONTACT_UPSERT) throw new RangeError('too many contacts');
            if (rows.length === 0) return 0;
            const params = [
              id,
              syncAt,
              rows.map(() => uuidv7()), // ignored on conflict: an existing row keeps its id
              rows.map((r) => r.kind),
              rows.map((r) => r.externalId),
              rows.map((r) => r.displayName),
              rows.map((r) => (r.kind === 'user' ? r.globalId : null)),
              rows.map((r) => (r.kind === 'user' ? r.isFriend : null)),
              rows.map((r) => (r.kind === 'group' ? r.memberCount : null)),
              rows.map((r) =>
                r.kind === 'user' && r.aliasName !== undefined ? r.aliasName : null,
              ),
              rows.map((r) => r.kind === 'user' && r.aliasName !== undefined),
              rows.map((r) => (r.kind === 'user' ? (r.phone ?? null) : null)),
              rows.map((r) => (r.kind === 'user' ? (r.accountStatus ?? null) : null)),
            ];
            const [account, , , kinds, externalIds, , globalIds, friends, , aliases, known] =
              params;
            await query(touchContactsSql, [
              account,
              kinds,
              externalIds,
              globalIds,
              friends,
              aliases,
              known,
            ]);
            return (await query(upsertContactsSql, params)).rowCount ?? 0;
          },
          markContactsGone: async (id, kind, syncAt, friendsOnly = false) =>
            (await query(markContactsGoneSql, [id, kind, syncAt, friendsOnly])).rowCount ?? 0,
          syncAvatars: async (id, rows) => {
            if (rows.length > MAX_CONTACT_UPSERT) throw new RangeError('too many avatars');
            if (rows.length === 0) return 0;
            const withUrl = rows.filter((r) => r.avatarUrl !== null);
            const cleared = rows.filter((r) => r.avatarUrl === null);
            await query('SAVEPOINT avatar_sync');
            try {
              let written = 0;
              if (withUrl.length > 0)
                written +=
                  (
                    await query(upsertAvatarsSql, [
                      id,
                      withUrl.map(() => uuidv7()), // ignored on conflict: an existing row keeps its id
                      withUrl.map((r) => r.kind),
                      withUrl.map((r) => r.externalId),
                      withUrl.map((r) => r.avatarUrl),
                    ])
                  ).rowCount ?? 0;
              if (cleared.length > 0)
                written +=
                  (
                    await query(clearAvatarsSql, [
                      id,
                      cleared.map((r) => r.kind),
                      cleared.map((r) => r.externalId),
                    ])
                  ).rowCount ?? 0;
              await query('RELEASE SAVEPOINT avatar_sync');
              return written;
            } catch {
              // Best effort: undo only the avatar statements. If the savepoint itself cannot be
              // undone the transaction is unusable, so that error propagates and the outer
              // transaction rolls back.
              await query('ROLLBACK TO SAVEPOINT avatar_sync');
              await query('RELEASE SAVEPOINT avatar_sync');
              return null;
            }
          },
          groupsToPull: async (id, limit) => {
            if (!(Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_GROUPS_TO_PULL))
              throw new RangeError('limit out of range');
            return (await query(groupsToPullSql, [id, limit])).rows as GroupToPull[];
          },
          markHistoryPulled: async (id, at) =>
            (await query(markHistoryPulledSql, [id, at])).rowCount ?? 0,
        };
        const result = await fn(q);
        await query('COMMIT');
        client.release();
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release(new Error('DB_FAILED'));
        throw error;
      }
    },
    close: () => pool.end(),
  };
}
