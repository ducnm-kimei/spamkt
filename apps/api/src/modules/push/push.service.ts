// S3-14a: per-user devices, encrypted only after choosing the persisted AAD row id.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  PUSH_DEVICE_MAX,
  pushDeviceListSchema,
  pushDeviceSchema,
  type PushDevice,
  type PushDeviceList,
  type PushSubscribeRequest,
} from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { API_CONFIG, type ApiConfig } from '../../platform/config/config.module.js';
import { CryptoService } from '../../platform/crypto/crypto.service.js';
import { readKeyVersion } from '../../platform/crypto/envelope.js';
import { Sensitive } from '../../platform/crypto/sensitive.js';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { deviceOf } from '../auth/auth.controller.js';
import type { SessionActor } from '../auth/session-management.service.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as repo from './push-subscriptions.repository.js';

@Injectable()
export class PushService {
  constructor(
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}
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
        await repo.evictBeyond(tx, actor.userId, PUSH_DEVICE_MAX, id);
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
    });
  }
}
