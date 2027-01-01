// S12-01c: shared world of the customer-portal booking suites (real HTTP + database): tenant A has
// a published branch and service, one performer with shifts on 12 days (96 hourly slots handed out
// once each by slot()), portal enabled on A and B (host c has no plan). Customers, sessions and
// appointments are synthetic; each test creates its own customer so suites never share state.
import { createHash, randomBytes } from 'node:crypto';
import {
  localDateTimeToUtcMs,
  PORTAL_SESSION_COOKIE,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
  type PortalAppointment,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { expect } from 'vitest';
import { HoldService } from '../../src/modules/booking/hold.service.js';
import type { ApiCallConfig } from '../../src/platform/config/config.module.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { withTenant } from '../../src/platform/db/index.js';
import { send, type Reply } from '../support/http.js';
import { seedAccount, seedSession } from './portal-account.fixture.js';
import { freshPhone, HOST, type PortalHost, startPortalApp } from './portal-flow.fixture.js';
import { portalWorld } from './portal.fixture.js';

const ZONE = 'Asia/Ho_Chi_Minh';
const DAYS = 12;
const PER_DAY = 8;

export interface PortalUser {
  readonly host: PortalHost;
  readonly tenantId: string;
  readonly customerId: string;
  readonly accountId: string;
  readonly sessionId: string;
  readonly cookie: string;
}

export const json = <T = Record<string, unknown>>(reply: Reply) => JSON.parse(reply.text) as T;
export const keyOf = () => `key-${uuid()}`;

export async function bookingWorld(opts: { logs?: string[]; calls?: ApiCallConfig } = {}) {
  const f = await portalWorld();
  const { server, port } = await startPortalApp(f, opts);
  const crypto = f.app.get(CryptoService, { strict: false });
  const holds = new HoldService();
  const tenantOf = (host: PortalHost) => ({ a: f.ta, b: f.tb, c: f.tc })[host];

  const setEnabled = async (actor: 'owner' | 'ownerB', enabled: boolean) => {
    const view = portalSettingsViewSchema.parse(JSON.parse((await f.call(actor, 'GET')).text));
    const reply = await f.call(actor, 'PUT', '/portal-settings', {
      ...portalSettingsBodySchema.strip().parse(view.settings),
      enabled,
    });
    expect(reply.status, reply.text).toBe(200);
  };
  await setEnabled('owner', true);
  await setEnabled('ownerB', true);
  for (const [path, payload] of [
    [
      `branches/${f.branchA}`,
      {
        version: 0,
        published: true,
        publicPhone: '+84909876543',
        zaloUrl: 'https://zalo.me/84909876543',
        sortOrder: 0,
      },
    ],
    [
      `services/${f.svc}`,
      { version: 0, published: true, publicDescription: 'Public care', sortOrder: 0 },
    ],
  ] as const) {
    const reply = await f.call('owner', 'PUT', `/portal-settings/${path}`, payload);
    expect(reply.status, reply.text).toBe(200);
  }
  const dates = await withTenant(f.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id,enabled)
      VALUES (${f.ta},${f.branchA},${f.svc},true)`);
    await tx.execute(sql`INSERT INTO branch_booking_settings(tenant_id,branch_id,min_lead_minutes,max_advance_days,use_shifts)
      VALUES (${f.ta},${f.branchA},60,14,true)`);
    await tx.execute(sql`INSERT INTO branch_opening_hours(tenant_id,branch_id,weekday,opens_at,closes_at)
      SELECT ${f.ta},${f.branchA},n,'09:00','18:00' FROM generate_series(1,7) n`);
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${f.ta},${f.branchA},${f.actors.tech.userId})`);
    await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
      VALUES (${f.ta},${f.branchA},${f.actors.tech.userId},${f.svc})`);
    const days = (
      await tx.execute<{ date: string }>(sql`SELECT to_char(
        (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + n, 'YYYY-MM-DD') AS date
        FROM generate_series(2, ${DAYS + 1}) n ORDER BY n`)
    ).rows.map((row) => row.date);
    for (const date of days) {
      const start = localDateTimeToUtcMs(date, 540, ZONE);
      await tx.execute(sql`INSERT INTO shifts(id,tenant_id,branch_id,user_id,work_date,starts_at,ends_at,created_by,version)
        VALUES (${uuid()},${f.ta},${f.branchA},${f.actors.tech.userId},${date}::date,
          ${new Date(start)},${new Date(start + 8 * 3600000)},${f.actors.owner.userId},1)`);
    }
    return days;
  });

  let used = 0;
  /** The next unused hourly slot of tenant A (ISO UTC); the performer is free there. */
  const slot = () => {
    const i = used++;
    if (i >= DAYS * PER_DAY) throw new Error('portal booking world is out of slots');
    return new Date(
      localDateTimeToUtcMs(dates[Math.floor(i / PER_DAY)]!, (9 + (i % PER_DAY)) * 60, ZONE),
    ).toISOString();
  };

  const call = (
    host: PortalHost,
    method: string,
    path: string,
    o: { cookie?: string; body?: unknown; headers?: Record<string, string | undefined> } = {},
  ) =>
    send(port, method, `${HOST[host]}:${port}`, path, {
      headers: {
        ...(o.cookie === undefined ? {} : { cookie: `${PORTAL_SESSION_COOKIE}=${o.cookie}` }),
        ...o.headers,
      },
      ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
    });

  const newUser = async (host: PortalHost = 'a'): Promise<PortalUser> => {
    const tenantId = tenantOf(host);
    const account = await seedAccount(crypto, tenantId, {
      phone: freshPhone(),
      password: 'Booking-pass-7x',
    });
    const session = await seedSession(tenantId, account.accountId);
    return {
      host,
      tenantId,
      customerId: account.customerId,
      accountId: account.accountId,
      sessionId: session.sessionId,
      cookie: session.token,
    };
  };

  const holdBody = (startsAt: string) => ({ branchId: f.branchA, serviceId: f.svc, startsAt });
  const hold = (u: PortalUser, startsAt = slot(), body: unknown = holdBody(startsAt)) =>
    call(u.host, 'POST', '/portal/me/holds', { cookie: u.cookie, body });
  const book = (u: PortalUser, holdId: string, o: { key?: string | null; body?: unknown } = {}) =>
    call(u.host, 'POST', '/portal/me/appointments', {
      cookie: u.cookie,
      body: o.body ?? { holdId, serviceId: f.svc },
      headers: o.key === null ? {} : { 'idempotency-key': o.key ?? keyOf() },
    });
  /** Hold + request over HTTP: a pending appointment of `u`. */
  const reserve = async (u: PortalUser, startsAt = slot()) => {
    const held = await hold(u, startsAt);
    expect(held.status, held.text).toBe(200);
    const reply = await book(u, json<{ holdId: string }>(held).holdId);
    expect(reply.status, reply.text).toBe(201);
    return { ...json<PortalAppointment>(reply), startsAtIso: startsAt };
  };
  const list = (u: PortalUser, query = '') =>
    call(u.host, 'GET', `/portal/me/appointments${query}`, { cookie: u.cookie });
  const detail = (u: PortalUser, id: string) =>
    call(u.host, 'GET', `/portal/me/appointments/${id}`, { cookie: u.cookie });
  const accept = (u: PortalUser, id: string, version: number) =>
    call(u.host, 'POST', `/portal/me/appointments/${id}/accept-proposal`, {
      cookie: u.cookie,
      body: { version },
    });

  const rows = <T extends Record<string, unknown>>(query: SQL, tenantId = f.ta) =>
    withTenant(tenantId, async (tx) => (await tx.execute<T>(query)).rows);
  const appointment = async (id: string) =>
    (
      await rows<
        Record<string, unknown>
      >(sql`SELECT status, version, source, customer_id::text AS "customerId",
        created_by, booking_link_id, consent_text_version, consented_at, customer_note,
        idempotency_key, starts_at, proposed_starts_at FROM appointments WHERE id = ${id}::uuid`)
    )[0];
  const count = async (query: SQL) => (await rows<{ n: number }>(query))[0]!.n;

  /** A staff appointment of the performer at `startsAt` (blocks that slot). */
  const staffAppointment = async (customerId: string, startsAt: string, status = 'confirmed') => {
    const id = uuid();
    await withTenant(f.ta, (tx) =>
      tx.execute(sql`INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,
        performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
        VALUES (${id},${f.ta},${customerId},${f.branchA},${f.svc},${f.actors.tech.userId},
        ${startsAt}::timestamptz,${startsAt}::timestamptz+interval '30 minutes',
        ${startsAt}::timestamptz+interval '30 minutes',${status},'staff',
        ${f.actors.owner.userId})`),
    );
    return id;
  };

  /** A `proposed` appointment of `customerId` (original and proposed frames are fresh slots), with
   * its proposal hold and one live proposal link whose raw token is returned. */
  const proposed = async (customerId: string) => {
    const original = slot();
    const proposal = slot();
    const appointmentId = uuid();
    await withTenant(f.ta, (tx) =>
      tx.execute(sql`INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,
        performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by,
        proposed_starts_at,proposed_ends_at,proposed_expires_at)
        VALUES (${appointmentId},${f.ta},${customerId},${f.branchA},${f.svc},${f.actors.tech.userId},
        ${original}::timestamptz,${original}::timestamptz+interval '30 minutes',
        ${original}::timestamptz+interval '30 minutes','proposed','staff',${f.actors.owner.userId},
        ${proposal}::timestamptz,${proposal}::timestamptz+interval '30 minutes',
        now()+interval '24 hours')`),
    );
    await holds.holdProposal(f.ta, {
      appointmentId,
      ownerId: appointmentId,
      branchId: f.branchA,
      serviceId: f.svc,
      startsAt: Date.parse(proposal),
      performerUserId: f.actors.tech.userId,
    });
    const token = randomBytes(32).toString('base64url');
    await withTenant(f.ta, async (tx) => {
      const conversationId = uuid();
      await tx.execute(sql`INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,
        thread_id,customer_id,status,status_at,last_message_at) VALUES (${conversationId},${f.ta},
        ${f.acctOk},${f.branchA},'user',${uuid()},${customerId},'new',now(),now())`);
      await tx.execute(sql`INSERT INTO booking_links (id,tenant_id,customer_id,branch_id,conversation_id,
        purpose,appointment_id,token_digest,expires_at,created_by)
        VALUES (${uuid()},${f.ta},${customerId},${f.branchA},${conversationId},'proposal',
        ${appointmentId},${createHash('sha256').update(Buffer.from(token, 'base64url')).digest()},
        now()+interval '1 day',${f.actors.owner.userId})`);
    });
    const version = (await appointment(appointmentId))!.version as number;
    return { appointmentId, original, proposal, version, token };
  };

  return {
    f,
    port,
    call,
    slot,
    newUser,
    holdBody,
    hold,
    book,
    reserve,
    list,
    detail,
    accept,
    rows,
    count,
    appointment,
    staffAppointment,
    proposed,
    setEnabled,
    close: async () => {
      await server.close();
      await f.close();
    },
  };
}
export type BookingWorld = Awaited<ReturnType<typeof bookingWorld>>;
