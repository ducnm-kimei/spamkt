import { channelAccountCommandSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  writeChannelAccountCommand,
  type ChannelAccountCommand,
} from '../../src/modules/channel/channel-command.js';
import {
  closeDatabase,
  DbAccessError,
  sqlStateOf,
  withTenant,
  type Tx,
} from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
const rowsFor = (tenantId: string, id: string) =>
  withTenant(tenantId, (tx) =>
    tx.execute<{
      tenant_id: string;
      event_type: string;
      payload_version: number;
      payload: unknown;
    }>(sql`SELECT tenant_id, event_type, payload_version, payload FROM outbox_events
  WHERE payload->>'channelAccountId' = ${id}`),
  );
describe('channel account command outbox', () => {
  it('writes the gateway v1 contract in the caller tenant', async () => {
    const tenantId = await createTestTenant('Channel command');
    const id = uuidv7();
    await withTenant(tenantId, (tx) => writeChannelAccountCommand(tx, id, 'rescan'));
    const { rows } = await rowsFor(tenantId, id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenant_id: tenantId,
      event_type: 'channel_account.command',
      payload_version: 1,
    });
    expect(channelAccountCommandSchema.parse(rows[0]!.payload)).toEqual({
      channelAccountId: id,
      command: 'rescan',
    });
  });
  it('rejects invalid input before any insert', async () => {
    const tenantId = await createTestTenant('Invalid channel command');
    const id = uuidv7();
    for (const [accountId, command] of [
      [id, 'reboot'],
      ['not-a-uuid', 'rescan'],
    ] as const) {
      await withTenant(tenantId, async (tx) => {
        await expect(
          writeChannelAccountCommand(tx, accountId, command as ChannelAccountCommand),
        ).rejects.toThrow();
      });
      expect((await rowsFor(tenantId, accountId)).rows).toHaveLength(0);
    }
    const execute = vi.fn();
    await expect(
      writeChannelAccountCommand(
        { execute } as unknown as Tx,
        id,
        'reboot' as ChannelAccountCommand,
      ),
    ).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
  it('rolls back with the caller transaction', async () => {
    const tenantId = await createTestTenant('Rollback channel command');
    const id = uuidv7();
    await expect(
      withTenant(tenantId, async (tx) => {
        await writeChannelAccountCommand(tx, id, 'rescan');
        throw new Error('ROLLBACK_TEST');
      }),
    ).rejects.toThrow('ROLLBACK_TEST');
    expect((await rowsFor(tenantId, id)).rows).toHaveLength(0);
  });
  it.each([false, true])('preserves DbAccessError identity (wrapped: %s)', async (wrapped) => {
    const error = new DbAccessError('TENANT_ID_INVALID');
    const tx = {
      execute: vi.fn().mockRejectedValue(wrapped ? { cause: error } : error),
    } as unknown as Tx;
    await expect(writeChannelAccountCommand(tx, uuidv7(), 'start')).rejects.toBe(error);
  });
  it('retains only SQLSTATE from database failures', async () => {
    const secret = 'private SQL and parameters';
    const tx = {
      execute: vi
        .fn()
        .mockRejectedValue({ cause: { code: '23503', query: secret, parameters: [secret] } }),
    } as unknown as Tx;
    try {
      await writeChannelAccountCommand(tx, uuidv7(), 'stop');
      throw new Error('EXPECTED_FAILURE');
    } catch (error) {
      expect(error).toMatchObject({ code: 'CHANNEL_COMMAND_DB_FAILED' });
      expect(sqlStateOf(error)).toBe('23503');
      expect(String(error) + JSON.stringify(error)).not.toContain(secret);
    }
  });
});
