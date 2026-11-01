// US-ADM-04 / S1-16m2: a removed hostname is a 404 on every instance once `tenant_domains.changed`
// reaches it, without waiting for the host cache TTL. A real ConfiguredTenantResolver (the API's own)
// with the Compose Postgres and Redis; the relay is replaced by publishing the event exactly as the
// relay does (`t:<tenant>:<type>`, {eventId, tenantId, type, version, data}).
import type { IncomingMessage } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { TENANT_DOMAINS_CHANGED } from '@spamkt/shared';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';
import { sql } from 'drizzle-orm';
import { closeDatabase, withPlatformTenant } from '../../src/platform/db/index.js';
import { EventSubscriber } from '../../src/platform/outbox/subscriber.js';
import { eventChannel } from '../../src/platform/outbox/relay.js';
import { ConfiguredTenantResolver } from '../../src/platform/tenant/tenant.js';
import {
  createProvisionedTenant,
  createTestPlatformAdmin,
} from '../support/provisioned-tenant-fixture.js';
import { freshSlug } from '../support/tenant-fixture.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
// The approved definers (migration 0028), called as the platform service does.
const addDomain = (tenantId: string, adminId: string, host: string) =>
  withPlatformTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(
      sql`SELECT public.platform_add_tenant_domain(${tenantId}::uuid, ${adminId}::uuid, ${host}, NULL, NULL) AS id`,
    );
    return { id: rows[0]!.id };
  });
const removeDomain = (tenantId: string, adminId: string, host: string) =>
  withPlatformTenant(tenantId, (tx) =>
    tx.execute(
      sql`SELECT public.platform_remove_tenant_domain(${tenantId}::uuid, ${adminId}::uuid, ${host}, NULL, NULL)`,
    ),
  );
afterAll(closeDatabase);

/** A spelling the event may carry: upper case (the contract lower-cases it). */
const spelled = (host: string) => host.toUpperCase();
const reqOf = (host: string) =>
  ({ headers: { host }, headersDistinct: { host: [host] } }) as unknown as IncomingMessage;
const resolves = (r: ConfiguredTenantResolver, host: string) =>
  r.resolve(reqOf(host)).then(
    (id) => id,
    () => null,
  );

describe('host cache invalidation on tenant_domains.changed', () => {
  it('drops a removed hostname (404) and an added one (no stale miss) on the instance, others stay cached', async () => {
    const adminId = await createTestPlatformAdmin();
    const t = await createProvisionedTenant({ adminId });
    const resolver = new ConfiguredTenantResolver(config);
    const pub = new Redis(redisOptions(config.redis));
    try {
      // The first positive answer starts the listener; wait until it is really subscribed.
      expect(await resolves(resolver, t.domain)).toBe(t.tenantId);
      expect(await resolver.domainChangesReady()).toBe(true);
      const host = `${freshSlug()}.example.vn`;
      expect(await resolves(resolver, host)).toBeNull(); // cached miss
      const added = await addDomain(t.tenantId, adminId, host);
      expect(await resolves(resolver, host)).toBeNull(); // still the cached miss
      const publish = (change: 'added' | 'removed') =>
        pub.publish(
          eventChannel(t.tenantId, TENANT_DOMAINS_CHANGED),
          JSON.stringify({
            eventId: uuidv7(),
            tenantId: t.tenantId,
            type: TENANT_DOMAINS_CHANGED,
            version: 1,
            data: {
              tenantId: t.tenantId,
              domainId: added.id,
              hostname: spelled(host),
              change,
              changedAt: new Date().toISOString(),
            },
          }),
        );
      const until = async (want: string | null) => {
        for (let i = 0; i < 50; i += 1) {
          if ((await resolves(resolver, host)) === want) return want;
          await sleep(50);
        }
        return await resolves(resolver, host);
      };
      await publish('added');
      expect(await until(t.tenantId)).toBe(t.tenantId);
      await removeDomain(t.tenantId, adminId, host);
      expect(await resolves(resolver, host)).toBe(t.tenantId); // cached until the event arrives
      await publish('removed');
      expect(await until(null)).toBeNull();
    } finally {
      pub.disconnect();
      resolver.onApplicationShutdown();
    }
  });

  it('retries the subscription at a later positive answer when Redis was not ready at the first', async () => {
    const adminId = await createTestPlatformAdmin();
    const t = await createProvisionedTenant({ adminId });
    const resolver = new ConfiguredTenantResolver(config);
    const start = vi
      .spyOn(EventSubscriber.prototype, 'start')
      .mockRejectedValueOnce(new Error('redis not ready'));
    try {
      expect(await resolves(resolver, t.domain)).toBe(t.tenantId);
      expect(await resolver.domainChangesReady()).toBe(false); // the first attempt failed
      // Within the pause nothing is retried.
      expect(await resolves(resolver, t.domain)).toBe(t.tenantId);
      expect(start).toHaveBeenCalledTimes(1);
      // After the pause the next positive answer tries again, and this time it subscribes.
      (resolver as unknown as { listenRetryAt: number }).listenRetryAt = 0;
      expect(await resolves(resolver, t.domain)).toBe(t.tenantId);
      expect(await resolver.domainChangesReady()).toBe(true);
      expect(start).toHaveBeenCalledTimes(2);
    } finally {
      start.mockRestore();
      resolver.onApplicationShutdown();
    }
  });
});
