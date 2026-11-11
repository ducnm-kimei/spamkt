import type { Redis } from 'ioredis';
import {
  inboundEventSchema,
  type InboundEvent,
  ZALO_CORE_GROUP,
  ZALO_CORE_BOOTSTRAP_CONSUMER,
  ZALO_RECORD_VERSION,
  zaloCoreAttemptsKey,
  zaloEventsStreamKey,
  zaloPinnedKey,
} from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';

type Scope = { tenantId: string; channelAccountId: string; kind: 'zalo_personal' };
type RawRef = { id: string; appendId: string };
type RawEnvelope = {
  listener: string;
  payload: unknown;
  receivedAt?: string;
  threadType?: unknown;
  rest?: unknown[];
};

export function createTestStreams(redis: Redis) {
  const prefix = `test:${uuidv7()}`;
  const indexKey = `${prefix}:streams`;
  const deadLetterKey = `${prefix}:dead`;
  const keys = new Set([indexKey, deadLetterKey]);
  const header = (scope: Scope, kind: string, appendId: string) => [
    'v',
    ZALO_RECORD_VERSION,
    'kind',
    kind,
    'append_id',
    appendId,
    'tenant_id',
    scope.tenantId.toLowerCase(),
    'channel_account_id',
    scope.channelAccountId.toLowerCase(),
    'channel_kind',
    scope.kind,
    'appended_at',
    new Date().toISOString(),
  ];
  const track = (id: string) => {
    const key = zaloEventsStreamKey(id);
    keys.add(key);
    keys.add(zaloCoreAttemptsKey(id));
    keys.add(zaloPinnedKey(id));
    return key;
  };
  const append = async (scope: Scope, kind: string, fields: string[]): Promise<RawRef> => {
    const appendId = uuidv7();
    const id = await redis.xadd(
      track(scope.channelAccountId),
      '*',
      ...header(scope, kind, appendId),
      ...fields,
    );
    if (!id) throw new Error('test append returned no id');
    return { id, appendId };
  };
  return {
    indexKey,
    deadLetterKey,
    async register(channelAccountId: string) {
      const key = track(channelAccountId);
      try {
        await redis.xgroup('CREATE', key, ZALO_CORE_GROUP, '0', 'MKSTREAM');
      } catch (err) {
        if (!(err instanceof Error && /^BUSYGROUP\b/.test(err.message))) throw err;
      }
      for (const name of [
        ZALO_CORE_BOOTSTRAP_CONSUMER,
        `${ZALO_CORE_BOOTSTRAP_CONSUMER}:witness`,
      ]) {
        await redis.xgroup('CREATECONSUMER', key, ZALO_CORE_GROUP, name);
      }
      await redis.sadd(indexKey, channelAccountId.toLowerCase());
    },
    appendRaw: (scope: Scope, envelope: RawEnvelope) =>
      append(scope, 'raw', ['payload', JSON.stringify(envelope)]),
    appendEvent(scope: Scope, event: InboundEvent, rawRef: RawRef | null) {
      const parsed = inboundEventSchema.parse(event);
      const data = {
        ...parsed,
        tenantId: parsed.tenantId.toLowerCase(),
        channelAccountId: parsed.channelAccountId.toLowerCase(),
      };
      if ('externalMessageId' in data && typeof data.externalMessageId === 'string')
        data.externalMessageId = data.externalMessageId.toLowerCase();
      return append(scope, 'event', [
        'event_type',
        parsed.type,
        ...(rawRef ? ['raw_append_id', rawRef.appendId, 'raw_id', rawRef.id] : []),
        'payload',
        JSON.stringify(data),
      ]);
    },
    /** An event payload exactly as given (no schema pass), e.g. one written before a field existed. */
    appendEventJson: (scope: Scope, eventType: string, payload: Record<string, unknown>) =>
      append(scope, 'event', ['event_type', eventType, 'payload', JSON.stringify(payload)]),
    async cleanup() {
      await redis.del(...keys);
    },
  };
}
