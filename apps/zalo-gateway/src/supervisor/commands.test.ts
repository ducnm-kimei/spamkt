// Real pub/sub on a dedicated socket; random tenants isolate channels across repeated test runs.
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { convertSync } from '../channel/sync-convert.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CHANNEL_ACCOUNT_COMMAND_EVENT, channelAccountCommandChannel } from '@spamkt/shared';
import { eventually } from '@spamkt/shared/testing/eventually';
import { connectRedis } from '../stream.js';
import { createGatewayLogger } from '../logger.js';
import { CommandSubscriber } from './commands.js';

const {
  REDIS_HOST = 'redis',
  REDIS_PORT = '6379',
  REDIS_DB = '0',
  REDIS_PASSWORD = '',
} = process.env;
const auth = REDIS_PASSWORD ? `:${encodeURIComponent(REDIS_PASSWORD)}@` : '';
let redis: Redis;
const subscribers: CommandSubscriber[] = [];
beforeAll(async () => {
  redis = await connectRedis(`redis://${auth}${REDIS_HOST}:${REDIS_PORT}/${REDIS_DB}`);
});
afterAll(async () => {
  for (const subscriber of subscribers) await subscriber.close();
  redis?.disconnect();
});
async function setup() {
  const tenantId = randomUUID(),
    channelAccountId = randomUUID();
  const lines: string[] = [];
  const supervisor = {
    listed: vi.fn(() => ({ tenantId, desiredState: 'running' as 'running' | 'stopped' })),
    rescan: vi.fn(async () => undefined),
    syncMessages: vi.fn(async () => ({
      ok: true as const,
      conversations: 2,
      messages: 5,
      ingested: 4,
      skipped: 1,
      errors: 0,
      types: { '0': 5 } as Record<string, number>,
    })),
  };
  const reconcile = vi.fn(async () => undefined);
  const subscriber = new CommandSubscriber(
    redis,
    supervisor,
    reconcile,
    createGatewayLogger('trace', { write: (line: string) => void lines.push(line) }),
    10, // resume delay
  );
  subscribers.push(subscriber);
  await subscriber.start();
  const event = (command = 'rescan') => ({
    eventId: randomUUID(),
    tenantId,
    type: CHANNEL_ACCOUNT_COMMAND_EVENT,
    version: 1,
    data: { channelAccountId, command },
  });
  const publish = (value: unknown) =>
    redis.publish(channelAccountCommandChannel(tenantId), JSON.stringify(value));
  return { supervisor, reconcile, subscriber, event, publish, lines, tenantId, channelAccountId };
}
describe('CommandSubscriber', () => {
  it('logs the sync diagnosis line', async () => {
    const s = await setup();
    s.supervisor.syncMessages.mockResolvedValueOnce({
      ok: false,
      code: 'sync_sdk_failed',
      diag: {
        stage: 'requesting',
        cause: 'connection_closed',
        durationMs: 5_000,
        conversations: 0,
        batches: 0,
        cmd: 590,
        outBytes: 420,
        closeCode: 1006,
        socketError: 'ECONNRESET',
      },
    } as never);
    // The dropped attempt is resumed; the next one succeeds.
    await s.publish(s.event('sync_messages'));
    await eventually(() => expect(s.lines.join('')).toContain('messages.sync_diag'));
    const line = s.lines.find((l) => l.includes('messages.sync_diag'))!;
    expect(JSON.parse(line)).toMatchObject({
      stage: 'requesting',
      cause: 'connection_closed',
      cmd: 590,
      outBytes: 420,
      closeCode: 1006,
      code: 'ECONNRESET',
    });
  });

  it('resumes a dropped sync with the conversations already stored', async () => {
    const s = await setup();
    // Every check failed at once: the longest key convertSync can make must survive the real logger.
    const [longest] = Object.keys(
      convertSync(
        { conversations: [{ messages: [{ msgType: 1, content: '{"title":"x"}' }] }] },
        'me',
      ).skips,
    ) as [string];
    expect(longest).toBe('ANON_OTHER_THR_SND_TIME_ID_TITLE');
    s.supervisor.syncMessages.mockImplementationOnce(async (...args: unknown[]) => {
      const { onProgress } = args[3] as { onProgress: (p: object) => void };
      onProgress({
        partitions: ['oneone/1'],
        done: 1,
        total: 2,
        messages: 3,
        skips: { [longest]: 2 },
      });
      return { ok: false, code: 'sync_messages_failed' } as never;
    });
    await s.publish(s.event('sync_messages'));
    await eventually(() => expect(s.supervisor.syncMessages).toHaveBeenCalledTimes(2));
    expect(s.supervisor.syncMessages.mock.calls[1]).toMatchObject([
      {},
      30,
      true,
      { skip: ['oneone/1'] },
    ]);
    const skip = s.lines.find((l) => l.includes(`SKIP_${longest}`));
    expect(JSON.parse(skip ?? '{}')).toMatchObject({ msg: 'messages.sync_progress', count: 2 });
    await eventually(() => expect(s.lines.join('')).toContain('messages.synced'));
  });

  it('stops resuming before the restart budget is at risk, and refuses a new sync', async () => {
    const s = await setup();
    s.supervisor.syncMessages.mockImplementation(async (...args: unknown[]) => {
      const { onProgress } = args[3] as { onProgress: (p: object) => void };
      const partitions = [randomUUID()]; // every attempt stores something: never "stalled"
      onProgress({ partitions, done: 1, total: 99, messages: 1 });
      return { ok: false, code: 'sync_messages_failed' } as never;
    });
    await s.publish(s.event('sync_messages'));
    await eventually(() => expect(s.lines.join('')).toContain('DROP_BUDGET'));
    expect(s.supervisor.syncMessages).toHaveBeenCalledTimes(4);
    await s.publish(s.event('sync_messages'));
    await eventually(() => expect(s.lines.join('').match(/DROP_BUDGET/g)).toHaveLength(2));
    expect(s.supervisor.syncMessages).toHaveBeenCalledTimes(4);
  });

  it('remembers what a stopped sync stored, and forgets once a sync completes', async () => {
    const s = await setup();
    s.supervisor.syncMessages.mockImplementationOnce(async (...args: unknown[]) => {
      const { onProgress } = args[3] as { onProgress: (p: object) => void };
      onProgress({ partitions: ['oneone/1'], done: 1, total: 2, messages: 1 });
      return { ok: false, code: 'sync_refused' } as never; // not resumed by itself
    });
    const skipped = (call: number) => (s.supervisor.syncMessages.mock.calls[call] as unknown[])[3];
    await s.publish(s.event('sync_messages'));
    await eventually(() => expect(s.lines.join('')).toContain('sync_refused'));
    await s.publish(s.event('sync_messages'));
    await eventually(() => expect(s.lines.join('')).toContain('messages.synced'));
    expect(skipped(1)).toMatchObject({ skip: ['oneone/1'] });
    await s.publish(s.event('sync_messages'));
    await eventually(() => expect(s.supervisor.syncMessages).toHaveBeenCalledTimes(3));
    expect(skipped(2)).toMatchObject({ skip: [] });
  });

  it('counts a session found down after a timeout against the hourly budget', async () => {
    const s = await setup();
    const stalled = { ok: false, code: 'sync_sdk_failed', diag: undefined };
    // Each round: a timeout, then the restarted session is not up yet, then up again.
    let call = 0;
    s.supervisor.syncMessages.mockImplementation(async (...args: unknown[]) => {
      if (call++ % 2 === 1) return { ok: false, code: 'not_connected' } as never;
      const { onProgress } = args[3] as { onProgress: (p: object) => void };
      onProgress({ partitions: [randomUUID()], done: 1, total: 99, messages: 1 });
      return { ...stalled, diag: { cause: 'phone_stalled' } } as never;
    });
    await s.publish(s.event('sync_messages'));
    await eventually(() => expect(s.lines.join('')).toContain('DROP_BUDGET'));
  });

  it('rescans once despite duplicate delivery; start and stop reconcile immediately', async () => {
    const s = await setup(),
      event = s.event();
    await s.publish(event);
    await s.publish(event);
    await eventually(() => expect(s.lines.join('')).toContain('COMMAND_DUPLICATE'));
    expect(s.supervisor.rescan).toHaveBeenCalledExactlyOnceWith(s.channelAccountId);
    await s.publish(s.event('start'));
    await s.publish(s.event('stop'));
    await eventually(() => expect(s.reconcile).toHaveBeenCalledTimes(3));
  });
  it('runs one 30-day phone sync per sync_messages command without blocking the queue', async () => {
    const s = await setup();
    let release: () => void = () => undefined;
    s.supervisor.syncMessages.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              ok: true,
              conversations: 0,
              messages: 0,
              ingested: 0,
              skipped: 0,
              errors: 0,
              types: {},
            });
        }),
    );
    await s.publish(s.event('sync_messages'));
    await eventually(() => expect(s.supervisor.syncMessages).toHaveBeenCalledTimes(1));
    expect(s.supervisor.syncMessages).toHaveBeenCalledWith(
      { tenantId: s.tenantId, channelAccountId: s.channelAccountId },
      30,
      true,
      expect.objectContaining({ skip: [] }),
    );
    // A command arriving while the phone has not answered is still handled.
    await s.publish(s.event('stop'));
    await eventually(() => expect(s.reconcile).toHaveBeenCalledTimes(2));
    release();
    expect(s.supervisor.rescan).not.toHaveBeenCalled();
  });
  it('logs the stable failure code and numeric SDK code of a failed phone sync, nothing else', async () => {
    const s = await setup();
    s.supervisor.syncMessages.mockResolvedValueOnce({
      ok: false,
      code: 'sync_refused',
      sdkCode: 114,
    } as never);
    await s.publish(s.event('sync_messages'));
    await eventually(() => expect(s.lines.join('')).toContain('"msg":"messages.sync_failed"'));
    const line = JSON.parse(s.lines.find((l) => l.includes('messages.sync_failed')) ?? '{}');
    expect(line).toMatchObject({ code: 'sync_refused', sdkCode: 114 });
  });

  it('drops malformed and foreign envelopes and accounts; a later valid command still acts', async () => {
    const s = await setup();
    await redis.publish(channelAccountCommandChannel(s.tenantId), '{secret malformed');
    await s.publish({ ...s.event(), tenantId: randomUUID() });
    await s.publish({ ...s.event(), version: 2 });
    await s.publish({ ...s.event(), extra: true });
    s.supervisor.listed.mockReturnValue({ tenantId: randomUUID(), desiredState: 'running' });
    await s.publish(s.event());
    await eventually(() => expect(s.reconcile).toHaveBeenCalledTimes(1));
    expect(s.supervisor.rescan).not.toHaveBeenCalled();
    s.supervisor.listed.mockReturnValue({ tenantId: s.tenantId, desiredState: 'stopped' });
    await s.publish(s.event());
    await eventually(() => expect(s.reconcile).toHaveBeenCalledTimes(2));
    expect(s.supervisor.rescan).not.toHaveBeenCalled();
    s.supervisor.listed.mockReturnValue({ tenantId: s.tenantId, desiredState: 'running' });
    await s.publish(s.event());
    await eventually(() => expect(s.supervisor.rescan).toHaveBeenCalledTimes(1));
    expect(s.lines.join('')).not.toContain('secret malformed');
  });
  it('never rescans on a failed fresh listing, logs a code and keeps receiving', async () => {
    const s = await setup();
    s.reconcile.mockRejectedValueOnce(new Error('secret driver message'));
    await s.publish(s.event());
    await eventually(() => expect(s.lines.join('')).toContain('COMMAND_FAILED'));
    expect(s.supervisor.rescan).not.toHaveBeenCalled();
    await s.publish(s.event());
    await eventually(() => expect(s.supervisor.rescan).toHaveBeenCalledTimes(1));
    expect(s.lines.join('')).not.toContain('secret driver message');
  });
  it('reconciles after a forced disconnect and reconnect and restores the subscription', async () => {
    const s = await setup();
    const ended = new Promise<void>((resolve) => s.subscriber.client.once('end', resolve));
    s.subscriber.client.disconnect();
    await ended;
    await s.subscriber.client.connect();
    await eventually(() => expect(s.reconcile).toHaveBeenCalledTimes(1));
    // PSUBSCRIBE acknowledgement is the barrier before publishing after reconnect.
    await s.subscriber.client.psubscribe(channelAccountCommandChannel(s.tenantId));
    await s.publish(s.event());
    await eventually(() => expect(s.supervisor.rescan).toHaveBeenCalledTimes(1));
  });
});
