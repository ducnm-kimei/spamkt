// The gateway's only SQL boundary: spa_gateway, fixed queries, tenant transactions under RLS.
import pg from 'pg';
import { z } from 'zod';
import type { StoredDek } from '@spamkt/shared/crypto';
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
}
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
