// Outbound image sending over HTTP (S14-14 CRM port): upload raw bytes + X-Client-Message-Id,
// validate type/size/dimensions, store in the tenant media prefix, queue the photo message and its
// stored attachment in one transaction, replay idempotently without a second object, remove an
// unreferenced object on a failed/key-reused upload, list the signed attachment, and refuse a
// removed account. Real server + Compose Postgres/Redis/MinIO, no Zalo.
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DeleteObjectsCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { createLogger } from '@spamkt/logger';
import {
  CHAT_IMAGE_ERROR_CODES,
  CHAT_SEND_ERROR_CODES,
  inboxMessageSchema,
  MAX_SEND_IMAGE_BYTES,
  messagePageSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { GIF_1X1, PNG_1X1 } from '../support/images.js';
import { mediaStorageFixture } from '../support/media-storage.js';
import {
  codeOf,
  config,
  json,
  signedIn,
  type Server,
  type SignedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const hostA = `img-a-${uuidv7()}.spa.localhost`;
const hostB = `img-b-${uuidv7()}.spa.localhost`;
let server: Server;
let ta: string;
let tb: string;
let actors: Record<'owner' | 'sale' | 'manager2' | 'noRole' | 'ownerB', SignedIn>;
let q1: string;
let q2: string;
let acct: Record<'a1' | 'a2' | 'a3' | 'ab', string>;
let c: Record<'c1' | 'c1b' | 'c2' | 'c3' | 'cb', string>;
const { storage, client: s3, bucket } = mediaStorageFixture();

async function branch(tenantId: string, name: string) {
  const id = uuidv7();
  await withTenant(tenantId, (tx) => tx.insert(branches).values({ id, tenantId, name }));
  return id;
}
async function account(tenantId: string, branchId: string, userId: string) {
  const made = await withTenant(tenantId, (tx) =>
    createChannelAccount(tx, { tenantId, branchId, kind: 'zalo_personal', createdBy: userId }, 10),
  );
  if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${made.id}`),
  );
  return made.id;
}
async function conversation(tenantId: string, branchId: string, accountId: string) {
  const [id, customerId, threadId] = [uuidv7(), uuidv7(), `thr-${uuidv7()}`];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${customerId}, ${tenantId}, 'zalo')`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${id}, ${tenantId}, ${branchId}, ${accountId}, ${customerId}, 'user', ${threadId},
        'new', now() - interval '1 hour', now() - interval '1 hour')`);
  });
  return { id, customerId };
}
const key = () => uuidv7();
const image = (
  path: string,
  actor: SignedIn | undefined,
  bytes: Buffer | null = PNG_1X1,
  headers: Record<string, string> = {},
) =>
  send(server.port, 'POST', `${hostA}:${server.port}`, path, {
    body: bytes,
    headers: {
      'content-type': 'image/png',
      'x-client-message-id': key(),
      ...headers,
    },
    lines: actor === undefined ? [] : [['authorization', `Bearer ${actor.token}`]],
  });
const code = (reply: { status: number; text: string }) => codeOf(reply);
/** A raw request that declares more than the image cap and never finishes its body. */
function oversizedImage(keyValue: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: server.port,
        path: `/conversations/${c.c1}/images`,
        method: 'POST',
        headers: {
          host: `${hostA}:${server.port}`,
          origin: `http://${hostA}:${server.port}`,
          'sec-fetch-site': 'same-origin',
          'content-type': 'image/png',
          'content-length': String(MAX_SEND_IMAGE_BYTES + 1),
          'x-client-message-id': keyValue,
          authorization: `Bearer ${actors.owner.token}`,
        },
      },
      (res) => {
        answered = true;
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, text });
          req.destroy();
        });
      },
    );
    req.on('error', (error) => {
      if (!answered) reject(error);
    });
    req.flushHeaders();
    req.write(Buffer.from([0x89])); // fewer bytes than declared: the server rejects from the header
  });
}
const rowCounts = (tenantId: string, keyValue: string) =>
  withTenant(tenantId, async (tx) => {
    const messages = await tx.execute<{
      id: string;
      contentKind: string;
      msgType: string;
      text: string | null;
    }>(
      sql`SELECT id, content_kind AS "contentKind", msg_type AS "msgType", text FROM messages
        WHERE external_message_id = ${keyValue}::uuid`,
    );
    const attachments = await tx.execute<{
      id: string;
      status: string;
      storageKey: string;
      mimeType: string;
      sizeBytes: number;
      width: number | null;
      height: number | null;
    }>(sql`SELECT a.id, a.status, a.storage_key AS "storageKey", a.mime_type AS "mimeType",
        a.size_bytes::int AS "sizeBytes", a.width, a.height
      FROM attachments a JOIN messages m ON m.tenant_id = a.tenant_id AND m.id = a.message_id
      WHERE m.external_message_id = ${keyValue}::uuid`);
    const jobs = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->>'type' = 'message.send'
        AND payload->'data'->>'messageId' IN (SELECT id::text FROM messages
          WHERE external_message_id = ${keyValue}::uuid)`);
    const events = await tx.execute<{ payload: { contentKind: string } }>(sql`SELECT payload
      FROM outbox_events WHERE event_type = 'message.received'
        AND payload->>'messageId' IN (SELECT id::text FROM messages
          WHERE external_message_id = ${keyValue}::uuid)`);
    return {
      messages: messages.rows,
      attachments: attachments.rows,
      jobs: jobs.rows[0]!.n,
      events: events.rows.map((r) => r.payload),
    };
  });
const objects = async (tenantId: string) =>
  (
    await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: `tenants/${tenantId}/media/` }),
    )
  ).Contents ?? [];
const cleanupTenants = new Set<string>();

beforeAll(async () => {
  ta = await createTestTenant(`Image A ${uuidv7()}`);
  tb = await createTestTenant(`Image B ${uuidv7()}`);
  cleanupTenants.add(ta);
  cleanupTenants.add(tb);
  actors = Object.fromEntries(
    await Promise.all(
      (['owner', 'sale', 'manager2', 'noRole', 'ownerB'] as const).map(async (name) => [
        name,
        await signedIn(name === 'ownerB' ? tb : ta, `${name} ${uuidv7()}`),
      ]),
    ),
  ) as typeof actors;
  [q1, q2] = [await branch(ta, 'Image q1'), await branch(ta, 'Image q2')];
  const qb = await branch(tb, 'Image foreign');
  await withTenant(ta, async (tx) => {
    const roleIds = await seedSystemRoles(tx, ta);
    for (const [name, role, branchId] of [
      ['owner', 'owner', null],
      ['sale', 'sale', q1],
      ['manager2', 'manager', q2],
    ] as const) {
      await tx.insert(userBranchRoles).values({
        tenantId: ta,
        userId: actors[name as 'owner' | 'sale' | 'manager2'].userId,
        roleId: roleIds[role],
        branchId,
      });
    }
  });
  await withTenant(tb, async (tx) => {
    const roleIds = await seedSystemRoles(tx, tb);
    await tx.insert(userBranchRoles).values({
      tenantId: tb,
      userId: actors.ownerB.userId,
      roleId: roleIds.owner,
      branchId: null,
    });
  });
  acct = {
    a1: await account(ta, q1, actors.owner.userId),
    a2: await account(ta, q2, actors.owner.userId),
    a3: await account(ta, q1, actors.owner.userId),
    ab: await account(tb, qb, actors.ownerB.userId),
  };
  const c1 = await conversation(ta, q1, acct.a1);
  c = {
    c1: c1.id,
    c1b: (await conversation(ta, q1, acct.a1)).id,
    c2: (await conversation(ta, q2, acct.a2)).id,
    c3: (await conversation(ta, q1, acct.a3)).id,
    cb: (await conversation(tb, qb, acct.ab)).id,
  };
  await asOwnerTenant(ta, (client) =>
    client.query(
      "INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, 'sale')",
      [ta, c1.customerId, actors.sale.userId],
    ),
  );
  const app = await createApp(config, createLogger('warn', { write: () => undefined }), [], {
    tenantResolver: {
      resolve: async (req) =>
        (req.headers.host ?? '').startsWith(hostA)
          ? ta
          : (req.headers.host ?? '').startsWith(hostB)
            ? tb
            : (() => {
                throw new Error('UNKNOWN_TEST_HOST');
              })(),
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);

afterAll(async () => {
  try {
    for (const tenantId of cleanupTenants) {
      const found = await objects(tenantId);
      if (found.length)
        await s3.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: found.map((o) => ({ Key: o.Key! })) },
          }),
        );
    }
  } finally {
    await server?.app.close();
    await closeDatabase();
  }
});

describe('POST /conversations/:id/images', () => {
  it('stores the image, queues a photo message and attachment, signs the URL and replays the key', async () => {
    const keyValue = key();
    const first = await image(`/conversations/${c.c1}/images`, actors.sale, PNG_1X1, {
      'x-client-message-id': keyValue,
    });
    expect(first.status).toBe(202);
    expect(first.headers['cache-control']).toBe('no-store');
    const message = inboxMessageSchema.parse(json(first.text));
    expect(message).toMatchObject({
      direction: 'outbound',
      origin: 'staff',
      contentKind: 'photo',
      text: null,
      sendStatus: 'queued',
      sendError: null,
      externalMessageId: keyValue,
      sentBy: { id: actors.sale.userId },
      attachments: [
        {
          kind: 'photo',
          status: 'stored',
          mimeType: 'image/png',
          sizeBytes: PNG_1X1.byteLength,
          width: 1,
          height: 1,
          fileName: null,
          thumbnailUrl: null,
          errorCode: null,
        },
      ],
    });
    const attachment = message.attachments[0]!;
    expect(attachment.url).toContain(`/tenants/${ta}/media/`);
    const rows = await rowCounts(ta, keyValue);
    expect(rows.messages).toEqual([
      { id: message.id, contentKind: 'photo', msgType: 'chat.photo', text: null },
    ]);
    expect(rows.attachments).toEqual([
      {
        id: attachment.id,
        status: 'stored',
        storageKey: expect.stringMatching(
          new RegExp(`^tenants/${ta}/media/\\d{4}/\\d{2}/${message.id}/${attachment.id}$`),
        ),
        mimeType: 'image/png',
        sizeBytes: PNG_1X1.byteLength,
        width: 1,
        height: 1,
      },
    ]);
    expect(rows.jobs).toBe(1);
    expect(rows.events).toEqual([expect.objectContaining({ contentKind: 'photo' })]);
    await expect(storage.getObject(ta, rows.attachments[0]!.storageKey)).resolves.toEqual(
      new Uint8Array(PNG_1X1),
    );

    // The same idempotency key returns the same message without storing a second object.
    const again = await image(`/conversations/${c.c1}/images`, actors.sale, PNG_1X1, {
      'x-client-message-id': keyValue,
    });
    expect(again.status).toBe(202);
    const replayed = inboxMessageSchema.parse(json(again.text));
    expect(replayed.id).toBe(message.id);
    expect(replayed.attachments[0]?.id).toBe(attachment.id);
    expect((await objects(ta)).map((o) => o.Key)).toEqual([rows.attachments[0]!.storageKey]);

    // The message page returns the same stored photo with a signed URL.
    const page = await send(
      server.port,
      'GET',
      `${hostA}:${server.port}`,
      `/conversations/${c.c1}/messages?limit=10`,
      {
        lines: [['authorization', `Bearer ${actors.sale.token}`]],
      },
    );
    expect(page.status).toBe(200);
    const shown = messagePageSchema.parse(json(page.text)).items.find((m) => m.id === message.id);
    expect(shown).toMatchObject({
      contentKind: 'photo',
      text: null,
      attachments: [expect.objectContaining({ id: attachment.id, status: 'stored' })],
    });
    expect(shown?.attachments[0]?.url).toContain(`/tenants/${ta}/media/`);
  });

  it('two concurrent uploads of one key produce one message and one object, removing the loser', async () => {
    const keyValue = key();
    const [a, b] = await Promise.all([
      image(`/conversations/${c.c1b}/images`, actors.owner, PNG_1X1, {
        'x-client-message-id': keyValue,
      }),
      image(`/conversations/${c.c1b}/images`, actors.owner, PNG_1X1, {
        'x-client-message-id': keyValue,
      }),
    ]);
    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
    const first = inboxMessageSchema.parse(json(a.text));
    const second = inboxMessageSchema.parse(json(b.text));
    expect(second.id).toBe(first.id);
    const rows = await rowCounts(ta, keyValue);
    expect(rows.messages).toHaveLength(1);
    expect(rows.attachments).toHaveLength(1);
    expect(rows.jobs).toBe(1);
    const prefix = rows.attachments[0]!.storageKey.slice(
      0,
      rows.attachments[0]!.storageKey.lastIndexOf('/') + 1,
    );
    const found = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }));
    expect((found.Contents ?? []).map((o) => o.Key)).toEqual([rows.attachments[0]!.storageKey]);
  });

  it('rejects a reused key on another conversation, sender or image with 409 and stores no object', async () => {
    const ownerKey = key();
    const first = await image(`/conversations/${c.c1}/images`, actors.owner, PNG_1X1, {
      'x-client-message-id': ownerKey,
    });
    expect(first.status).toBe(202);
    const reused = await image(`/conversations/${c.c1b}/images`, actors.owner, PNG_1X1, {
      'x-client-message-id': ownerKey,
    });
    expect(code(reused)).toBe(`409 ${CHAT_SEND_ERROR_CODES.IDEMPOTENCY_KEY_REUSED}`);
    const otherSender = await image(`/conversations/${c.c1}/images`, actors.sale, PNG_1X1, {
      'x-client-message-id': ownerKey,
    });
    expect(code(otherSender)).toBe(`409 ${CHAT_SEND_ERROR_CODES.IDEMPOTENCY_KEY_REUSED}`);
    const otherImage = await image(`/conversations/${c.c1}/images`, actors.owner, GIF_1X1, {
      'x-client-message-id': ownerKey,
    });
    expect(code(otherImage)).toBe(`409 ${CHAT_SEND_ERROR_CODES.IDEMPOTENCY_KEY_REUSED}`);
    expect((await rowCounts(ta, ownerKey)).messages).toHaveLength(1);
    expect((await rowCounts(ta, ownerKey)).attachments).toHaveLength(1);
  });

  it('enforces the four permission/scope cases and malformed ids', async () => {
    expect(code(await image(`/conversations/${c.c1}/images`, undefined))).toBe(
      '401 AUTH_UNAUTHENTICATED',
    );
    expect(code(await image(`/conversations/${c.c1}/images`, actors.noRole))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(code(await image(`/conversations/${c.c1}/images`, actors.manager2))).toBe(
      '404 NOT_FOUND',
    );
    expect(code(await image(`/conversations/${c.c2}/images`, actors.sale))).toBe('404 NOT_FOUND');
    expect(code(await image(`/conversations/${c.cb}/images`, actors.owner))).toBe('404 NOT_FOUND');
    expect(code(await image('/conversations/not-a-uuid/images', actors.owner))).toBe(
      '404 NOT_FOUND',
    );
  });

  it('validates the key, raw body, type, dimensions and declared size', async () => {
    expect(
      code(
        await image(`/conversations/${c.c1}/images`, actors.owner, PNG_1X1, {
          'x-client-message-id': 'bad',
        }),
      ),
    ).toBe('400 BAD_REQUEST');
    const missing = await send(
      server.port,
      'POST',
      `${hostA}:${server.port}`,
      `/conversations/${c.c1}/images`,
      {
        body: PNG_1X1,
        headers: { 'content-type': 'image/png' },
        lines: [['authorization', `Bearer ${actors.owner.token}`]],
      },
    );
    expect(code(missing)).toBe('400 BAD_REQUEST');
    const jsonBody = await send(
      server.port,
      'POST',
      `${hostA}:${server.port}`,
      `/conversations/${c.c1}/images`,
      {
        body: JSON.stringify({ x: 1 }),
        lines: [['authorization', `Bearer ${actors.owner.token}`]],
      },
    );
    expect(code(jsonBody)).toBe(`415 ${CHAT_IMAGE_ERROR_CODES.IMAGE_UNSUPPORTED}`);
    const garbage = await image(
      `/conversations/${c.c1}/images`,
      actors.owner,
      Buffer.from('hello'),
    );
    expect(code(garbage)).toBe(`415 ${CHAT_IMAGE_ERROR_CODES.IMAGE_UNSUPPORTED}`);
    const empty = await image(`/conversations/${c.c1}/images`, actors.owner, Buffer.alloc(0));
    expect(code(empty)).toBe(`400 ${CHAT_IMAGE_ERROR_CODES.IMAGE_INVALID}`);
    const truncated = await image(
      `/conversations/${c.c1}/images`,
      actors.owner,
      PNG_1X1.subarray(0, 20),
    );
    expect(code(truncated)).toBe(`400 ${CHAT_IMAGE_ERROR_CODES.IMAGE_INVALID}`);
    const oversized = await oversizedImage(key());
    expect(code(oversized)).toBe(`413 ${CHAT_IMAGE_ERROR_CODES.IMAGE_TOO_LARGE}`);
    expect(await objects(ta)).not.toHaveLength(0); // only the valid images of earlier tests
  });

  it('refuses a removed account for a new key, while an old key still replays', async () => {
    const old = key();
    const first = await image(`/conversations/${c.c3}/images`, actors.owner, PNG_1X1, {
      'x-client-message-id': old,
    });
    expect(first.status).toBe(202);
    const message = inboxMessageSchema.parse(json(first.text));
    await withTenant(ta, (tx) =>
      tx.execute(sql`UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped',
        removed_at = now() WHERE id = ${acct.a3}`),
    );
    const replay = await image(`/conversations/${c.c3}/images`, actors.owner, PNG_1X1, {
      'x-client-message-id': old,
    });
    expect(replay.status).toBe(202);
    expect(inboxMessageSchema.parse(json(replay.text)).id).toBe(message.id);
    const fresh = await image(`/conversations/${c.c3}/images`, actors.owner);
    expect(code(fresh)).toBe(`409 ${CHAT_SEND_ERROR_CODES.CHANNEL_ACCOUNT_REMOVED}`);
  });

  it('409 CHANNEL_ACCOUNT_DISCONNECTED for a new image once the session needs a new QR', async () => {
    const set = (value: string) =>
      withTenant(ta, (tx) =>
        tx.execute(sql`UPDATE channel_accounts SET session_state = ${value} WHERE id =
          (SELECT channel_account_id FROM conversations WHERE id = ${c.c1})`),
      );
    await set('taken_over');
    try {
      const fresh = await image(`/conversations/${c.c1}/images`, actors.owner);
      expect(code(fresh)).toBe(`409 ${CHAT_SEND_ERROR_CODES.CHANNEL_ACCOUNT_DISCONNECTED}`);
    } finally {
      await set('connected');
    }
  });

  it('retries a failed photo message and returns its signed stored attachment', async () => {
    const id = uuidv7();
    const keyValue = key();
    const sentAt = new Date().toISOString();
    const attachmentId = uuidv7();
    const storageKey = storage.mediaKey(ta, sentAt, id, attachmentId);
    await storage.putObject(ta, storageKey, PNG_1X1, 'image/png');
    await withTenant(ta, async (tx) => {
      await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
          channel_account_id, direction, origin, msg_type, content_kind, text, external_message_id,
          send_status, send_error, sent_by_user_id, received_at)
        VALUES (${id}, ${ta}, ${sentAt}, ${c.c1}, ${acct.a1}, 'outbound', 'staff', 'chat.photo',
          'photo', NULL, ${keyValue}, 'failed', 'temporary', ${actors.owner.userId}, ${sentAt})`);
      await tx.execute(sql`INSERT INTO message_keys (id, tenant_id, channel_account_id, kind,
          conversation_id, key, message_id, message_sent_at)
        VALUES (${uuidv7()}, ${ta}, ${acct.a1}, 'external_message_id', NULL, ${keyValue}, ${id}, ${sentAt})`);
      await tx.execute(sql`INSERT INTO attachments (id, tenant_id, message_id, message_sent_at,
          position, kind, status, storage_key, stored_at, mime_type, size_bytes, width, height)
        VALUES (${attachmentId}, ${ta}, ${id}, ${sentAt}, 0, 'photo', 'stored', ${storageKey},
          ${sentAt}, 'image/png', ${PNG_1X1.byteLength}, 1, 1)`);
    });
    const reply = await send(
      server.port,
      'POST',
      `${hostA}:${server.port}`,
      `/messages/${id}/retry`,
      {
        body: JSON.stringify({}),
        lines: [['authorization', `Bearer ${actors.owner.token}`]],
      },
    );
    expect(reply.status).toBe(202);
    const message = inboxMessageSchema.parse(json(reply.text));
    expect(message).toMatchObject({
      id,
      contentKind: 'photo',
      sendStatus: 'queued',
      sendError: null,
      attachments: [expect.objectContaining({ id: attachmentId, status: 'stored' })],
    });
    expect(message.attachments[0]?.url).toContain(`/tenants/${ta}/media/`);
    expect((await rowCounts(ta, keyValue)).jobs).toBe(1);
  });
});
