// S3-14a/b: per-user devices, encrypted only after choosing the persisted AAD row id; audit
// push.subscription_changed in the same transaction; a test push to the caller's own current device.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  PUSH_DEVICE_MAX,
  PUSH_ERROR_CODES,
  PUSH_TEST_COOLDOWN_S,
  pushDeviceListSchema,
  pushDeviceSchema,
  type PushOpenedRequest,
  type PushDevice,
  type PushDeviceList,
  type PushSubscribeRequest,
  type PushTestRequest,
  type PushTestResponse,
} from '@spamkt/shared';
import type { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { API_CONFIG, type ApiConfig } from '../../platform/config/config.module.js';
import { CryptoService } from '../../platform/crypto/crypto.service.js';
import { readKeyVersion } from '../../platform/crypto/envelope.js';
import { Sensitive } from '../../platform/crypto/sensitive.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { deviceOf } from '../auth/auth.controller.js';
import type { SessionActor } from '../auth/session-management.service.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { recordPushMetric } from './push-limits.js';
import { diagnosticPayload } from './push-payload.js';
import { PUSH_TTL_S, PushEndpointRefusedError, webPushTransport } from './push-transport.js';
import * as repo from './push-subscriptions.repository.js';

export const PUSH_REDIS = Symbol('PUSH_REDIS');
const SEND_TIMEOUT_MS = 10_000;
type Change = 'registered' | 'removed' | 'evicted' | 'expired';

@Injectable()
export class PushService {
  constructor(
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(PUSH_REDIS) private readonly redis: Redis,
  ) {}
  // S3-15e2; US-PUSH-05, -07; brainstorm §3.9; invariants 1, 7, 10.
  // Counts only for the authenticated tenant: no DB access or audit, no kind or user id stored.
  async opened(actor: SessionActor, input: PushOpenedRequest): Promise<void> {
    void input; // The boundary validates kind; metrics deliberately do not retain it.
    try {
      await recordPushMetric(this.redis, actor.tenantId, 'opened');
    } catch {
      throw new AppException(503, PUSH_ERROR_CODES.METRIC_UNAVAILABLE, undefined, { quiet: true });
    }
  }
  private changed(tx: Tx, actor: SessionActor, objectId: string, action: Change) {
    return this.audit.record(tx, {
      action: 'push.subscription_changed',
      actor: { kind: 'user', id: actor.userId },
      objectId,
      after: { action },
    });
  }
  async register(
    actor: SessionActor,
    input: PushSubscribeRequest,
    userAgent: string | undefined,
  ): Promise<PushDevice> {
    return withTenant(actor.tenantId, async (tx) => {
      await repo.lockUser(tx, actor.userId);
      if (!(await repo.lockLiveSession(tx, actor.userId, actor.sessionId))) {
        throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
      }
      await repo.purgeDeadSessions(tx, actor.userId); // dead sessions: no audit
      const value = new Sensitive(input.subscription.endpoint);
      let hex = await this.crypto.blindIndex(tx, actor.tenantId, value, 'push_endpoint');
      if (hex === null) {
        await this.crypto.initialize(tx, actor.tenantId);
        hex = await this.crypto.blindIndex(tx, actor.tenantId, value, 'push_endpoint');
      }
      if (hex === null) throw new AppException(500, API_ERROR_CODES.INTERNAL_ERROR);
      const endpointBidx = Buffer.from(hex, 'hex');
      const label = deviceOf(userAgent).label;
      const platform =
        label === 'iPhone' || label === 'iPad'
          ? 'ios'
          : label === 'Android'
            ? 'android'
            : label
              ? 'desktop'
              : 'other';
      const deviceLabel =
        Array.from(label ?? '')
          .slice(0, 60)
          .join('') || null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const found = await repo.findByBidxForUpdate(tx, endpointBidx);
        const id = found ?? uuidv7();
        const encrypt = (column: string, text: string) =>
          this.crypto.encrypt(
            tx,
            actor.tenantId,
            `push_subscriptions.${column}:${id}`,
            new Sensitive(Buffer.from(text, 'utf8')),
          );
        const endpointEnc = await encrypt('endpoint_enc', input.subscription.endpoint);
        const p256dhEnc = await encrypt('p256dh_enc', input.subscription.keys.p256dh);
        const authEnc = await encrypt('auth_enc', input.subscription.keys.auth);
        const keyVersion = readKeyVersion(endpointEnc);
        if (readKeyVersion(p256dhEnc) !== keyVersion || readKeyVersion(authEnc) !== keyVersion) {
          throw new Error('push encryption version mismatch');
        }
        const row: repo.SubscriptionRow = {
          id,
          userId: actor.userId,
          sessionId: actor.sessionId,
          platform,
          deviceLabel,
          endpointEnc,
          p256dhEnc,
          authEnc,
          keyVersion,
          endpointBidx,
        };
        if (found !== undefined) await repo.updateSubscription(tx, id, row);
        else if (!(await repo.insertSubscription(tx, row))) continue;
        await this.changed(tx, actor, id, 'registered');
        for (const evicted of await repo.evictBeyond(tx, actor.userId, PUSH_DEVICE_MAX, id))
          await this.changed(tx, actor, evicted, 'evicted');
        const device = (await repo.listLive(tx, actor.userId, actor.sessionId)).find(
          (item) => item.id === id,
        );
        return pushDeviceSchema.parse(device);
      }
      throw new AppException(409, API_ERROR_CODES.CONFLICT);
    });
  }
  async list(actor: SessionActor): Promise<PushDeviceList> {
    return withTenant(actor.tenantId, async (tx) =>
      pushDeviceListSchema.parse({
        items: await repo.listLive(tx, actor.userId, actor.sessionId),
        vapidPublicKey: this.config.push?.publicKey ?? null,
      }),
    );
  }
  async remove(actor: SessionActor, id: string): Promise<void> {
    if (!z.uuid().safeParse(id).success) throw scopedNotFound();
    await withTenant(actor.tenantId, async (tx) => {
      if (!(await repo.deleteOwn(tx, actor.userId, id.toLowerCase()))) throw scopedNotFound();
      await this.changed(tx, actor, id.toLowerCase(), 'removed');
    });
  }
  /** US-PUSH-09: the diagnostic to the caller's own device of THIS session. The device is looked up
   * before the cooldown is taken (a 404 costs none; WSM lesson 10); the send runs outside any
   * transaction; no retry; the push service's status and body never reach the reply or a log. */
  async test(actor: SessionActor, input: PushTestRequest): Promise<PushTestResponse> {
    const push = this.config.push;
    if (push === undefined) {
      throw new AppException(503, PUSH_ERROR_CODES.NOT_CONFIGURED, undefined, { quiet: true });
    }
    if (!z.uuid().safeParse(input.subscriptionId).success) throw scopedNotFound();
    const id = input.subscriptionId.toLowerCase();
    const plain = await withTenant(actor.tenantId, async (tx) => {
      const row = await repo.findOwnCurrent(tx, actor.userId, actor.sessionId, id);
      if (row === undefined) throw scopedNotFound();
      const open = async (column: string, value: Buffer) =>
        (
          await this.crypto.decrypt(tx, actor.tenantId, `push_subscriptions.${column}:${id}`, value)
        ).reveal();
      return {
        endpoint: await open('endpoint_enc', row.endpointEnc),
        p256dh: await open('p256dh_enc', row.p256dhEnc),
        auth: await open('auth_enc', row.authEnc),
      };
    });
    try {
      await this.coolDown(actor.tenantId, id);
      await webPushTransport(
        {
          endpoint: plain.endpoint.toString('utf8'),
          keys: { p256dh: plain.p256dh.toString('utf8'), auth: plain.auth.toString('utf8') },
        },
        diagnosticPayload(false),
        {
          TTL: PUSH_TTL_S,
          timeout: SEND_TIMEOUT_MS,
          vapidDetails: {
            subject: push.subject,
            publicKey: push.publicKey,
            privateKey: push.privateKey(),
          },
        },
      );
    } catch (error) {
      if (error instanceof AppException || error instanceof PushEndpointRefusedError) throw error;
      const status = (error as { statusCode?: unknown } | null)?.statusCode; // WebPushError
      await withTenant(actor.tenantId, async (tx) => {
        if (status === 404 || status === 410) {
          if (await repo.deleteOwn(tx, actor.userId, id))
            await this.changed(tx, actor, id, 'expired');
        } else await repo.recordTestResult(tx, id, 'failure');
      });
      if (status === 404 || status === 410) {
        throw new AppException(410, PUSH_ERROR_CODES.SUBSCRIPTION_EXPIRED);
      }
      const code =
        status === 401 || status === 403
          ? PUSH_ERROR_CODES.AUTH_REJECTED
          : PUSH_ERROR_CODES.DELIVERY_FAILED;
      throw new AppException(502, code, undefined, { quiet: true });
    } finally {
      for (const value of Object.values(plain)) value.fill(0);
    }
    await withTenant(actor.tenantId, (tx) => repo.recordTestResult(tx, id, 'success'));
    return { status: 'accepted' };
  }
  /** SET NX PX: one test per device per window across every API instance; fail closed. */
  private async coolDown(tenantId: string, id: string): Promise<void> {
    const key = `push:test:${tenantId}:${id}`;
    let wait: number | undefined;
    try {
      const taken = await this.redis.set(key, '1', 'PX', PUSH_TEST_COOLDOWN_S * 1000, 'NX');
      if (taken === null) wait = await this.redis.pttl(key);
    } catch {
      throw new AppException(503, PUSH_ERROR_CODES.TEST_UNAVAILABLE, undefined, { quiet: true });
    }
    if (wait !== undefined) {
      const retryAfter = Math.max(1, Math.ceil(wait / 1000));
      throw new AppException(429, PUSH_ERROR_CODES.TEST_COOLDOWN, undefined, { retryAfter });
    }
  }
}
