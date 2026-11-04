// Pool construction and query failures with mocks: no database connection is opened.
import { beforeEach, expect, it, vi } from 'vitest';
import { loadGatewayConfig } from '../config.js';
import {
  createGatewayDb,
  DB_CONNECT_TIMEOUT_MS,
  DB_IDLE_TRANSACTION_TIMEOUT_MS,
  DB_QUERY_TIMEOUT_MS,
  DB_STATEMENT_TIMEOUT_MS,
} from './gateway-db.js';

const mocks = vi.hoisted(() => ({ Pool: vi.fn(), on: vi.fn(), end: vi.fn(async () => undefined) }));
vi.mock('pg', () => ({ default: { Pool: mocks.Pool } }));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.Pool.mockImplementation(function () {
    return { on: mocks.on, end: mocks.end };
  });
});
it('bounds pool acquisition, queries, statements and idle transactions', async () => {
  const config = loadGatewayConfig({
    NODE_ENV: 'test',
    DB_HOST: 'postgres',
    DB_NAME: 'test',
    DB_GATEWAY_PASSWORD: 'secret',
    DB_POOL_MAX: '3',
  });
  const db = createGatewayDb(config.db!);
  expect(mocks.Pool).toHaveBeenCalledWith(
    expect.objectContaining({
      max: 3,
      application_name: 'zalo-gateway',
      connectionTimeoutMillis: 5_000,
      query_timeout: 6_000,
      statement_timeout: 5_000,
      idle_in_transaction_session_timeout: 10_000,
    }),
  );
  expect(DB_CONNECT_TIMEOUT_MS).toBe(5_000);
  expect(DB_STATEMENT_TIMEOUT_MS).toBeLessThan(DB_QUERY_TIMEOUT_MS);
  expect(DB_IDLE_TRANSACTION_TIMEOUT_MS).toBeGreaterThan(DB_QUERY_TIMEOUT_MS);
  await db.close();
  expect(mocks.end).toHaveBeenCalledTimes(1);
});

it.each([
  ['23505', 'channel_accounts_active_self_uid_key', 'ACCOUNT_IN_USE'],
  ['23505', 'another_unique', 'DB_FAILED'],
  ['42501', 'channel_accounts_active_self_uid_key', 'DB_FAILED'],
])(
  'maps only the session identity unique violation (%s, %s)',
  async (code, constraint, expected) => {
    const query = vi.fn(async (sql: string) => {
      if (sql.startsWith('UPDATE'))
        throw Object.assign(new Error('database failure'), { code, constraint });
      return { rows: [], rowCount: 0 };
    });
    const release = vi.fn();
    mocks.Pool.mockImplementationOnce(function () {
      return {
        on: mocks.on,
        end: mocks.end,
        connect: async () => ({ query, release }),
      };
    });
    const config = loadGatewayConfig({
      NODE_ENV: 'test',
      DB_HOST: 'postgres',
      DB_NAME: 'test',
      DB_GATEWAY_PASSWORD: 'secret',
    });
    const db = createGatewayDb(config.db!);
    await expect(
      db.withTenant('0199c000-0000-7000-8000-000000000001', (q) =>
        q.writeSession(
          '0199c000-0000-7000-8000-0000000000a1',
          Buffer.from('sealed'),
          1,
          '123',
          'Private Name',
        ),
      ),
    ).rejects.toMatchObject({ code: expected, message: expected });
    expect(query).toHaveBeenCalledWith('ROLLBACK');
    expect(release).toHaveBeenCalledOnce();
    await db.close();
  },
);
