// S12-03c (CLAUDE.md invariants 1, 2, 7, 10): the durable `customer_push.appointment` job (queue
// `push`). Enqueued in the appointment change's own transaction (no Redis I/O before commit); the
// job carries the appointment id and the kind only. The runner re-checks everything at send time in
// one short tenant transaction (portal state, appointment state, owner, live sessions, privacy),
// sends outside any transaction, and never rethrows after a send started (a retry would send
// twice). Endpoint and keys are decrypted here only, wiped after the send, never logged.
import { createHash } from 'node:crypto';
import { JOB_CATALOGUE, type AppointmentStatus, type CustomerPushKind } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import type { ApiConfig } from '../../../platform/config/config.module.js';
import type { CryptoService } from '../../../platform/crypto/crypto.service.js';
import type { Sensitive } from '../../../platform/crypto/sensitive.js';
import type { Tx } from '../../../platform/db/index.js';
import { enqueue, type JobHandlers, type JobRunner } from '../../../platform/queue/index.js';
import {
  PUSH_SEND_TIMEOUT_MS,
  PUSH_TTL_S,
  type PushTransport,
  webPushTransport,
} from '../../push/push-transport.js';
import { portalState } from '../portal-gate.js';
import { buildCustomerAppointmentPayload } from './customer-push-payload.js';
import * as repo from './customer-push-recipients.repository.js';

export const CUSTOMER_PUSH_JOB = 'customer_push.appointment';
const SEND_CONCURRENCY = 4;

/** `mark` keeps the job idempotent per event (version, reminder id), never per time. */
export async function enqueueCustomerPush(
  tx: Tx,
  appointmentId: string,
  kind: CustomerPushKind,
  mark: string,
): Promise<void> {
  const tenant = (
    await tx.execute<{ id: string }>(sql`SELECT current_setting('app.tenant_id') AS id`)
  ).rows[0]!;
  await enqueue(
    tx,
    {
      tenantId: tenant.id,
      type: CUSTOMER_PUSH_JOB,
      version: 1,
      data: { appointmentId, kind },
    },
    undefined,
    {
      jobId: uuidv5(`${appointmentId.toLowerCase()}/customer-push/${kind}/${mark}`, uuidv5.URL),
    },
  );
}

const STATUS_KIND: Partial<Record<AppointmentStatus, CustomerPushKind>> = {
  confirmed: 'appointment_confirmed',
  rejected: 'appointment_rejected',
  proposed: 'appointment_proposed',
  cancelled: 'appointment_cancelled',
};

/** A transition into a status the customer is told about; any other status does nothing. */
export async function enqueueCustomerPushForStatus(
  tx: Tx,
  appointmentId: string,
  to: AppointmentStatus,
  version: number,
): Promise<void> {
  const kind = STATUS_KIND[to];
  if (kind !== undefined) await enqueueCustomerPush(tx, appointmentId, kind, String(version));
}

export interface CustomerPushDeps {
  readonly config: Pick<ApiConfig, 'push' | 'pushDelivery'>;
  readonly crypto: Pick<CryptoService, 'decrypt'>;
  /** Injection point (tests); default webPushTransport. */
  readonly transport?: PushTransport;
}

interface Opened {
  readonly id: string;
  readonly updatedAt: string;
  readonly endpoint: Sensitive<Buffer>;
  readonly p256dh: Sensitive<Buffer>;
  readonly auth: Sensitive<Buffer>;
}

export function createCustomerPushHandlers(deps: CustomerPushDeps): JobHandlers {
  const runner: JobRunner = {
    async run(data, job) {
      const { push, pushDelivery } = deps.config;
      if (push === undefined || !pushDelivery.enabled || pushDelivery.userCap === 0) return;
      const parsed = JOB_CATALOGUE[CUSTOMER_PUSH_JOB].data[1].safeParse(data);
      if (!parsed.success) return;
      const { appointmentId, kind } = parsed.data;
      const found = await job.inTenant(async (tx) => {
        if ((await portalState(tx)) !== 'available') return undefined;
        const owner = await repo.readOwner(tx, appointmentId, kind);
        if (owner === undefined) return undefined;
        const rows = await repo.liveDevices(tx, owner);
        if (rows.length === 0) return undefined;
        const view = await repo.tenantView(tx);
        const devices: Opened[] = [];
        for (const row of rows) {
          const open = (column: string, value: Buffer) =>
            deps.crypto.decrypt(
              tx,
              job.tenantId,
              `customer_push_subscriptions.${column}:${row.id}`,
              value,
            );
          try {
            devices.push({
              id: row.id,
              updatedAt: row.updatedAt,
              endpoint: await open('endpoint_enc', row.endpoint_enc),
              p256dh: await open('p256dh_enc', row.p256dh_enc),
              auth: await open('auth_enc', row.auth_enc),
            });
          } catch {
            // that device only; the error (it may name a key) never leaves this block
          }
        }
        return { view, devices };
      });
      if (found === undefined || found.devices.length === 0) return;
      const { view, devices } = found;
      const payload = buildCustomerAppointmentPayload({
        kind,
        appointmentId,
        privacy: view.privacy,
        spaName: view.spaName,
      });
      const options = {
        TTL: PUSH_TTL_S,
        urgency: 'high',
        topic: createHash('sha256')
          .update(`${kind}:${appointmentId}`)
          .digest('base64url')
          .slice(0, 32),
        timeout: PUSH_SEND_TIMEOUT_MS,
        vapidDetails: {
          subject: push.subject,
          publicKey: push.publicKey,
          privateKey: push.privateKey(),
        },
      } satisfies Parameters<PushTransport>[2];
      const transport = deps.transport ?? webPushTransport;
      const gone: Opened[] = [];
      let next = 0;
      const lane = async (): Promise<void> => {
        while (next < devices.length) {
          const device = devices[next++]!;
          const plain = [device.endpoint.reveal(), device.p256dh.reveal(), device.auth.reveal()];
          try {
            const [endpoint, p256dh, auth] = plain.map((value) => value.toString('utf8'));
            await transport(
              { endpoint: endpoint!, keys: { p256dh: p256dh!, auth: auth! } },
              payload,
              { ...options },
            );
          } catch (error) {
            const status = (error as { statusCode?: unknown } | null)?.statusCode; // never reported
            if (status === 404 || status === 410) gone.push(device);
          } finally {
            for (const value of plain) value.fill(0);
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(SEND_CONCURRENCY, devices.length) }, () => lane()),
      );
      if (gone.length === 0) return;
      try {
        await job.inTenant(async (tx) => {
          for (const device of gone) await repo.deleteIfUnchanged(tx, device.id, device.updatedAt);
        });
      } catch {
        // bookkeeping only: never rethrown, a retry would send the push again
      }
    },
  };
  return { [CUSTOMER_PUSH_JOB]: { 1: runner } };
}
