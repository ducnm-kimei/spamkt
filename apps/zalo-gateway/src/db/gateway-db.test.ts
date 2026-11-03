// Pool construction only: no database connection is opened.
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
