// S3-12i (Q-28 (1a)+(3a); brainstorm §3.7, §3.10-3.12; US-CUS-08/09/10; permissions.md §2, §8;
// CLAUDE.md invariants 2 and 7): clinical text never leaves the clinical answers. Over real HTTP,
// spa_app under RLS, the Compose MinIO bucket spamkt-test and Valkey: the owner sets the consent
// text version, a consent is recorded on kB, the skin profile and two notes are written with unique
// markers (LEAK-SKIN-<rand>, LEAK-NOTE-<rand>), one photo is uploaded and confirmed, GET /clinical
// is read and a signed URL issued, then requests carrying a marker fail (400 for a 4001-character
// body, 409 for a stale version and for a customer without consent, 500 for an audit failure).
// No marker, and no object key prefix tenants/<t>/clinical/ outside the slot and URL answers,
// reaches: the whole debug log, the customer list/profile/consents/timeline, the inbox list and
// kB's conversation detail/messages/notes/assignees, the tenant's audit_logs and outbox_events,
// an owner socket's realtime frames (the clinical outbox rows are published like the relay would,
// no relay: not a serial suite) and the error bodies. Last, every consent/clinical route has its
// ROUTE_SPECS entry and its auth.guard.test.ts row (12 routes).
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import {
  CLINICAL_TEXT_MAX,
  clinicalPhotoMetaSchema,
  clinicalPhotoUploadSchema,
  clinicalPhotoUrlSchema,
  clinicalProfileWriteSchema,
  customerClinicalSchema,
  REALTIME_EVENTS,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import sharp from 'sharp';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  CHAT_EVENT_VERSION,
  CONVERSATION_UPDATED_EVENT,
} from '../../src/modules/chat/chat-events.js';
import { RealtimeServer } from '../../src/modules/realtime/realtime.server.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { eventChannel } from '../../src/platform/outbox/relay.js';
import { ROUTE_SPECS } from '../support/permission-specs.js';
import { connectSocket, type Socket } from '../support/realtime-client.js';
import { codeOf, config, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';

type Reply = { status: number; text: string; headers: Record<string, unknown> };
type Got = { event: string; payload: unknown };

const RAND = randomBytes(6).toString('hex');
const SKIN = `LEAK-SKIN-${RAND}`;
const NOTE = `LEAK-NOTE-${RAND}`;
/** Every marker written or sent; each must appear only in the clinical read answers. */
const MARKERS = [SKIN, NOTE];
const CLINICAL_ROUTES = [
  'GET /customers/:id/consents',
  'POST /customers/:id/consents',
  'GET /customers/:id/clinical',
  'GET /customers/:id/clinical/notes',
  'PATCH /customers/:id/clinical/profile',
  'POST /customers/:id/clinical/notes',
  'PUT /customers/:id/clinical/sessions/:appointmentId/metrics',
  'PUT /customers/:id/clinical/visibility',
  'POST /customers/:id/clinical/photos/uploads',
  'POST /customers/:id/clinical/photos',
  'POST /customers/:id/clinical/photos/:photoId/url',
  'DELETE /customers/:id/clinical/photos/:photoId',
];

const store = (() => {
  const found = config.storage;
  if (found === undefined || found.bucket !== 'spamkt-test')
    throw new Error('clinical leak scan requires tools storage bucket spamkt-test');
  return found;
})();
const bucket = store.bucket;
const redis = new Redis(redisOptions(config.redis));

let w: ProfileWorld;
let s3: S3Client;
let keyPrefix = '';
let socket: Socket;
const frames: Got[] = [];
/** The clinical reads (they carry the markers by design: the non-vacuous check). */
const clinicalReads: Reply[] = [];
/** The failed requests carrying a marker, by expected code. */
const errors: { want: string; reply: Reply }[] = [];
/** Outbox rows of the clinical flow that were published to the realtime fan-out. */
let republished = 0;

const call = (key: Key, method: string, path: string, body?: unknown) =>
  request(w, key, method, path, body);
const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;
const ok = (reply: Reply, status: number) => {
  expect(reply.status, reply.text).toBe(status);
  return json(reply.text);
};

async function until(check: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  await vi.waitFor(
    async () => {
      if (!(await check())) throw new Error('not yet');
    },
    { timeout: ms, interval: 50 },
  );
}
/** Publishes like relay.ts: `{eventId, tenantId, type, version, data}` on `t:<tenant>:<type>`. */
const publish = (eventId: string, type: string, version: number, data: unknown) =>
  redis.publish(
    eventChannel(w.ta, type),
    JSON.stringify({ eventId, tenantId: w.ta, type, version, data }),
  );
/** A conversation.updated of cvB (owner reads it), published until the owner socket receives it:
 * the subscriber is up, and everything published before it for the tenant has been handled. */
async function barrier(): Promise<void> {
  const at = new Date(Date.UTC(2030, 0, 1, 0, 0, 0, frames.length + 1)).toISOString();
  const seen = () =>
    frames.some(
      (f) =>
        f.event === REALTIME_EVENTS.conversationUpdated &&
        (f.payload as { lastMessageAt?: string }).lastMessageAt === at,
    );
  await until(async () => {
    if (seen()) return true;
    await publish(uuidv7(), CONVERSATION_UPDATED_EVENT, CHAT_EVENT_VERSION, {
      conversationId: w.cv.cvB,
      status: 'open',
      lastMessageAt: at,
    });
    return seen();
  });
}

async function jpeg(): Promise<Buffer> {
  return sharp({ create: { width: 24, height: 12, channels: 3, background: 'blue' } })
    .withExif({ IFD0: { ImageDescription: SKIN } })
    .jpeg()
    .toBuffer();
}
/** The presigned POST, sent to the internal endpoint (the policy signature does not cover it). */
async function put(fields: Record<string, string>, bytes: Uint8Array): Promise<number> {
  const form = new FormData();
  for (const [n, v] of Object.entries(fields)) form.append(n, v);
  form.append('file', new Blob([Buffer.from(bytes)]), 'photo.jpg');
  const target = `${store.endpoint.replace(/\/$/, '')}/${bucket}`;
  return (await fetch(target, { method: 'POST', body: form })).status;
}

/** Fails if any text holds a marker or the clinical object key prefix. */
function clean(label: string, text: string) {
  for (const marker of MARKERS) expect(text, `${label}: ${marker}`).not.toContain(marker);
  expect(text, `${label}: object key`).not.toContain(keyPrefix);
}

beforeAll(async () => {
  w = await buildProfileWorld('clinical-leak');
  keyPrefix = `tenants/${w.ta}/clinical/`;
  s3 = new S3Client({
    endpoint: store.endpoint,
    region: store.region,
    forcePathStyle: true,
    credentials: { accessKeyId: store.accessKeyId, secretAccessKey: store.secretAccessKey() },
  });

  // The owner's socket, live through every write.
  socket = await connectSocket(w.server.port, w.host, w.actors.owner.token);
  socket.onAny((event: string, payload: unknown) => void frames.push({ event, payload }));
  await barrier();
  const known = await inTenant<{ id: string }>(sql`SELECT id::text AS id FROM outbox_events`);
  const outboxBefore = new Set(known.map((r) => r.id));

  // Consent text version, then a consent on kB.
  ok(await call('owner', 'PATCH', '/tenant', { consentTextVersion: `v-${RAND}` }), 200);
  ok(
    await call('doctor', 'POST', `/customers/${w.k.kB}/consents`, {
      status: 'granted',
      branchId: w.B,
    }),
    201,
  );
  // The skin profile (three fields) and two notes, each with a marker.
  const profile = clinicalProfileWriteSchema.parse(
    ok(
      await call('owner', 'PATCH', `/customers/${w.k.kB}/clinical/profile`, {
        version: 0,
        skinCondition: `${SKIN} da dau`,
        allergies: `${SKIN} di ung`,
        contraindications: `${SKIN} chong chi dinh`,
      }),
      200,
    ),
  );
  expect(profile.version).toBe(1);
  for (const [key, kind, n] of [
    ['doctor', 'doctor_note', 1],
    ['owner', 'session_note', 2],
  ] as const)
    ok(
      await call(key, 'POST', `/customers/${w.k.kB}/clinical/notes`, {
        kind,
        body: `${NOTE} ghi chu ${n}`,
        branchId: w.B,
      }),
      201,
    );
  // One photo: slot, presigned POST to MinIO, confirm.
  const slot = clinicalPhotoUploadSchema.parse(
    ok(
      await call('owner', 'POST', `/customers/${w.k.kB}/clinical/photos/uploads`, {
        contentType: 'image/jpeg',
      }),
      201,
    ),
  );
  expect(slot.fields.key?.startsWith(keyPrefix)).toBe(true);
  expect(await put(slot.fields, await jpeg())).toBe(204);
  const photo = clinicalPhotoMetaSchema.parse(
    ok(
      await call('owner', 'POST', `/customers/${w.k.kB}/clinical/photos`, {
        uploadId: slot.uploadId,
        kind: 'before',
      }),
      201,
    ),
  );
  // The audited reads and a signed URL.
  for (const key of ['owner', 'doctor'] as const) {
    const reply = await call(key, 'GET', `/customers/${w.k.kB}/clinical`);
    customerClinicalSchema.parse(ok(reply, 200));
    clinicalReads.push(reply);
  }
  const notesPage = await call('owner', 'GET', `/customers/${w.k.kB}/clinical/notes`);
  ok(notesPage, 200);
  clinicalReads.push(notesPage);
  const urlPath = `/customers/${w.k.kB}/clinical/photos/${photo.id}/url`;
  const url = clinicalPhotoUrlSchema.parse(ok(await call('owner', 'POST', urlPath, {}), 200));
  expect(new URL(url.url).pathname).toContain(`clinical/${w.k.kB}/${photo.id}`);

  // Failed requests carrying a marker.
  const long = `${NOTE} ${'x'.repeat(CLINICAL_TEXT_MAX)}`.slice(0, CLINICAL_TEXT_MAX + 1);
  expect([...long]).toHaveLength(CLINICAL_TEXT_MAX + 1);
  errors.push(
    {
      want: '400 BAD_REQUEST',
      reply: await call('owner', 'POST', `/customers/${w.k.kB}/clinical/notes`, {
        kind: 'doctor_note',
        body: long,
        branchId: w.B,
      }),
    },
    {
      want: '400 BAD_REQUEST',
      reply: await call('owner', 'PATCH', `/customers/${w.k.kB}/clinical/profile`, {
        version: 1,
        skinCondition: long.replace(NOTE, SKIN).padEnd(CLINICAL_TEXT_MAX + 1, 'y'),
      }),
    },
    {
      want: '409 VERSION_CONFLICT',
      reply: await call('owner', 'PATCH', `/customers/${w.k.kB}/clinical/profile`, {
        version: 0,
        skinCondition: `${SKIN} stale`,
      }),
    },
    {
      want: '409 CONSENT_REQUIRED',
      reply: await call('owner', 'POST', `/customers/${w.k.kC}/clinical/notes`, {
        kind: 'session_note',
        body: `${NOTE} no consent`,
        branchId: w.C,
      }),
    },
  );
  const original = AuditWriter.prototype.record;
  const spy = vi.spyOn(AuditWriter.prototype, 'record').mockImplementation(function (
    this: AuditWriter,
    ...args: Parameters<AuditWriter['record']>
  ) {
    if (args[1].action === 'customer.clinical_changed') throw new Error('AUDIT_DOWN');
    return original.apply(this, args);
  });
  try {
    errors.push({
      want: '500 INTERNAL_ERROR',
      reply: await call('owner', 'POST', `/customers/${w.k.kB}/clinical/notes`, {
        kind: 'doctor_note',
        body: `${NOTE} audit down`,
        branchId: w.B,
      }),
    });
  } finally {
    spy.mockRestore();
  }

  // What the relay would publish for this flow, then a barrier on the owner socket.
  const rows = await inTenant<{ id: string; type: string; version: number; payload: unknown }>(
    sql`SELECT id::text AS id, event_type AS type, payload_version AS version, payload
      FROM outbox_events WHERE event_type <> 'queue.job' ORDER BY created_at, id`,
  );
  for (const row of rows.filter((r) => !outboxBefore.has(r.id))) {
    await publish(row.id, row.type, row.version, row.payload);
    republished += 1;
  }
  await barrier();
  const sid = w.actors.owner.sid;
  const server = w.server.app.get(RealtimeServer);
  const resyncs = () => frames.filter((f) => f.event === REALTIME_EVENTS.resync).length;
  const before = resyncs();
  server.emitToSessions(w.ta, [sid], REALTIME_EVENTS.resync, {});
  await until(() => resyncs() > before);
}, 120_000);

afterAll(async () => {
  try {
    const keys = (
      await s3?.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `tenants/${w?.ta}/` }))
    )?.Contents;
    if (keys?.length)
      await s3.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: keys.map((k) => ({ Key: k.Key! })) },
        }),
      );
  } finally {
    redis.disconnect();
    await w?.server.app.close();
    await closeDatabase();
  }
});

describe('clinical leak scan', () => {
  it('the clinical reads do carry the markers (the scan is not vacuous)', () => {
    const all = clinicalReads.map((r) => r.text).join('\n');
    for (const marker of MARKERS) expect(all).toContain(marker);
    expect(all).not.toContain(keyPrefix);
  });

  it('no marker or object key in the whole debug log', () => {
    expect(w.logs.length).toBeGreaterThan(0);
    clean('log', w.logs.join('\n'));
    expect(w.logs.join('\n')).not.toContain('X-Amz-Signature');
  });

  it('no marker or object key in the customer list, profile, consents and timeline', async () => {
    const kB = `/customers/${w.k.kB}`;
    const replies: [string, Reply][] = [
      ['GET /customers owner', await call('owner', 'GET', '/customers')],
      ['GET /customers/:id owner', await call('owner', 'GET', kB)],
      ['GET /customers/:id/consents owner', await call('owner', 'GET', `${kB}/consents`)],
      ['GET /customers/:id/timeline owner', await call('owner', 'GET', `${kB}/timeline`)],
      ['GET /customers/:id/timeline doctor', await call('doctor', 'GET', `${kB}/timeline`)],
    ];
    for (const [label, reply] of replies) {
      expect(reply.status, `${label}: ${reply.text}`).toBe(200);
      clean(label, reply.text);
    }
    expect(replies[0]![1].text).toContain(w.k.kB);
  });

  it('no marker or object key in the inbox list and kB’s conversations', async () => {
    const replies: [string, Reply][] = [
      ['GET /conversations', await call('owner', 'GET', '/conversations')],
      ['GET /conversations/counts', await call('owner', 'GET', '/conversations/counts')],
    ];
    for (const cv of [w.cv.cvB, w.cv.cvC])
      for (const suffix of ['', '/messages', '/notes', '/assignees'])
        replies.push([
          `GET /conversations/:id${suffix}`,
          await call('owner', 'GET', `/conversations/${cv}${suffix}`),
        ]);
    for (const [label, reply] of replies) {
      expect(reply.status, `${label}: ${reply.text}`).toBe(200);
      clean(label, reply.text);
    }
    expect(replies[0]![1].text).toContain(w.cv.cvB);
  });

  it('no marker or object key in the tenant’s audit_logs and outbox_events', async () => {
    const rows = await inTenant<{ row: string }>(sql`SELECT row_to_json(a)::text AS row
        FROM audit_logs a
      UNION ALL SELECT row_to_json(o)::text FROM outbox_events o`);
    const all = rows.map((r) => r.row).join('\n');
    expect(all).toContain('customer.clinical_changed');
    expect(all).toContain('customer.clinical_viewed');
    expect(all).toContain('customer.consent_changed');
    clean('audit/outbox', all);
  });

  it('no marker or object key in any realtime frame the owner received', () => {
    expect(republished).toBeGreaterThan(0);
    expect(frames.some((f) => f.event === REALTIME_EVENTS.resync)).toBe(true);
    clean('realtime', JSON.stringify(frames));
  });

  it('no marker or object key in the 400, 409 and 500 bodies', () => {
    for (const { want, reply } of errors) {
      expect(codeOf(reply), reply.text).toBe(want);
      expect(reply.headers['cache-control']).toBe('no-store');
      clean(want, reply.text);
    }
  });
});

describe('route matrix', () => {
  it('every consent and clinical route has a ROUTE_SPECS entry (12 routes)', () => {
    const listed = Object.keys(ROUTE_SPECS).filter((r) =>
      /^[A-Z]+ \/customers\/:id\/(consents|clinical)(\/|$)/.test(r),
    );
    expect(listed.sort()).toEqual([...CLINICAL_ROUTES].sort());
  });

  it('every consent and clinical route has an auth.guard.test.ts row', () => {
    const table = readFileSync(new URL('../auth/auth.guard.test.ts', import.meta.url), 'utf8');
    const row = /'([A-Z]+ \/customers\/:id\/(?:consents|clinical)[^']*)':/g;
    const rows = [...table.matchAll(row)].map((m) => m[1]);
    expect([...new Set(rows)].sort()).toEqual([...CLINICAL_ROUTES].sort());
  });
});
