import { readdirSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PUSH_SETTING_KINDS, PUSH_PLATFORM_VALUES } from '@spamkt/shared';
import { PUSH_NOTIFICATION_KINDS, PUSH_PLATFORMS } from '../../src/db/schema/index.js';

const dir = new URL('../../src/modules/push/', import.meta.url);
const rules = [
  /logger/,
  /console\./,
  /withPlatform/,
  /(?:modules\/auth|\.\.\/auth)\/sessions\.repository/,
];
const violations = (text: string) => rules.filter((rule) => rule.test(text));
const listProjection = (text: string) =>
  /function listLive\b[\s\S]*?SELECT([\s\S]*?)FROM/.exec(text)?.[1];
describe('push source boundary', () => {
  it('forbids unsafe dependencies and secret list projections', () => {
    const files = readdirSync(dir).filter(
      (f) => f.endsWith('.ts') && !f.startsWith('dev-push') && f !== 'push-payload.ts',
    );
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const file of files)
      expect(violations(readFileSync(new URL(file, dir), 'utf8')), file).toEqual([]);
    const projection = listProjection(
      readFileSync(new URL('push-subscriptions.repository.ts', dir), 'utf8'),
    );
    expect(projection).toBeDefined();
    expect(projection).not.toMatch(/endpoint_enc|p256dh_enc|auth_enc|endpoint_bidx|\*/);
    expect(PUSH_PLATFORM_VALUES).toEqual(PUSH_PLATFORMS);
    expect(fileURLToPath(dir)).toContain('/modules/push/');
  });
  it.each([
    'logger.info(x)',
    'console.log(x)',
    'withPlatform(x)',
    "import x from '../auth/sessions.repository.js'",
  ])('detects a forbidden sample %#', (text) => expect(violations(text)).toHaveLength(1));
  it.each(['endpoint_enc', 'p256dh_enc', 'auth_enc'])('detects secret projection %s', (column) => {
    expect(
      listProjection(`function listLive() { SELECT ${column} FROM push_subscriptions }`),
    ).toMatch(/endpoint_enc|p256dh_enc|auth_enc/);
  });
});

// S3-14b (brainstorm §2 direction B): every UPDATE that sets user_sessions.revoked_at must delete
// the push subscriptions of exactly the sessions it revoked, in the same transaction.
const src = new URL('../../src/', import.meta.url);
const REVOKES = [/revokedAt: NOW/g, /UPDATE\s+user_sessions\s+SET\s+revoked_at\s*=\s*now\(\)/g];
const IMPORTS =
  /import\s*\{[^}]*\bdeleteSessionPushSubscriptions\b[^}]*\}\s*from\s*'[^']*push\/push-subscriptions\.repository\.js'/;
const CALLS = /\bdeleteSessionPushSubscriptions\(\s*tx\s*,/g;
/** The revoking statements of a file without a matching cleanup, 0 when it is compliant. */
function missingCleanup(text: string): number {
  const revokes = REVOKES.reduce((n, re) => n + (text.match(re)?.length ?? 0), 0);
  if (revokes === 0) return 0;
  const calls = IMPORTS.test(text) ? (text.match(CALLS)?.length ?? 0) : 0;
  return Math.max(0, revokes - calls);
}
function sources(dir: URL): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const url = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
    const path = relative(fileURLToPath(src), fileURLToPath(url));
    if (path.startsWith('modules/platform')) return []; // platform_sessions, not user_sessions
    if (entry.isDirectory()) return sources(url);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}
describe('session end deletes push subscriptions (S3-14b)', () => {
  it('every user_sessions revocation in apps/api/src imports and calls the cleanup', () => {
    const revokers = sources(src).filter((path) =>
      REVOKES.some((re) => new RegExp(re.source).test(readFileSync(new URL(path, src), 'utf8'))),
    );
    expect(revokers.sort()).toEqual([
      'modules/auth/sessions.repository.ts',
      'modules/auth/tenant-suspension.consumer.ts',
    ]);
    for (const path of revokers)
      expect(missingCleanup(readFileSync(new URL(path, src), 'utf8')), path).toBe(0);
  });
  it.each([
    'await tx.update(userSessions).set({ revokedAt: NOW, revokeReason: reason })',
    'await tx.execute(sql`UPDATE user_sessions SET revoked_at = now() WHERE id = ${id}`)',
    // Imported but not called for the second revocation.
    `import { deleteSessionPushSubscriptions } from '../push/push-subscriptions.repository.js';
     a.set({ revokedAt: NOW }); await deleteSessionPushSubscriptions(tx, [id]);
     b.set({ revokedAt: NOW });`,
    // Called but never imported from the push repository.
    'x.set({ revokedAt: NOW }); await deleteSessionPushSubscriptions(tx, ids);',
  ])('detects a revocation without cleanup %#', (text) => {
    expect(missingCleanup(text)).toBeGreaterThan(0);
  });
  it('accepts a revocation followed by its cleanup', () => {
    expect(
      missingCleanup(`import { deleteSessionPushSubscriptions } from '../push/push-subscriptions.repository.js';
        x.set({ revokedAt: NOW }); await deleteSessionPushSubscriptions(tx, [sessionId]);`),
    ).toBe(0);
  });
});

describe('notification settings boundary (S3-14c)', () => {
  it('shared notification kinds match the database catalogue', () => {
    expect(PUSH_SETTING_KINDS).toEqual(PUSH_NOTIFICATION_KINDS);
  });
  it('only tenant.repository writes the privacyMode key', () => {
    const paths = sources(src).filter((path) => {
      const code = readFileSync(new URL(path, src), 'utf8').replace(/^\s*\/\/.*$/gm, '');
      return /privacyMode/.test(code);
    });
    expect(paths).toEqual(['modules/tenant/tenant.repository.ts']);
  });
});

// S3-15c (brainstorm §3.3-§3.5; invariants 7, 10): one web-push entry point (allowlist re-checked
// where the request leaves), one TTL, PUSH_* read only by platform/config, and the new pure push
// files never log.
const TRANSPORT = 'modules/push/push-transport.ts';
const QUIET = ['modules/push/push-limits.ts', 'modules/push/push-payload.ts', TRANSPORT];
function deliveryViolations(path: string, text: string): string[] {
  const found: string[] = [];
  if (/from\s+'web-push'|import\(\s*'web-push'\s*\)/.test(text) && path !== TRANSPORT)
    found.push('web-push');
  if (/\bPUSH_TTL_S\s*=/.test(text) && path !== TRANSPORT) found.push('PUSH_TTL_S');
  if (/process\.env\.PUSH_/.test(text) && !path.startsWith('platform/config/')) found.push('env');
  if (QUIET.includes(path) && /logger|console\./.test(text)) found.push('log');
  return found;
}
function allSources(dir: URL): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const url = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
    if (entry.isDirectory()) return allSources(url);
    return entry.name.endsWith('.ts') ? [relative(fileURLToPath(src), fileURLToPath(url))] : [];
  });
}
describe('push delivery boundary (S3-15c)', () => {
  it('holds over apps/api/src', () => {
    const paths = allSources(src);
    for (const path of QUIET) expect(paths).toContain(path);
    for (const path of paths)
      expect(deliveryViolations(path, readFileSync(new URL(path, src), 'utf8')), path).toEqual([]);
  });
  it.each([
    ['modules/push/dev-push.service.ts', "import webpush from 'web-push';", 'web-push'],
    ['modules/push/push.service.ts', "import type { RequestOptions } from 'web-push';", 'web-push'],
    ['modules/push/push.service.ts', 'export const PUSH_TTL_S = 300;', 'PUSH_TTL_S'],
    ['modules/push/push-limits.ts', 'const cap = process.env.PUSH_USER_CAP;', 'env'],
    ['modules/push/push-limits.ts', 'logger.warn(x)', 'log'],
    ['modules/push/push-payload.ts', 'console.log(x)', 'log'],
    [TRANSPORT, 'console.error(x)', 'log'],
  ])('detects a forbidden sample in %s %#', (path, text, rule) => {
    expect(deliveryViolations(path, text)).toEqual([rule]);
  });
  it('accepts the allowed places', () => {
    expect(
      deliveryViolations(TRANSPORT, "import webpush from 'web-push'; const PUSH_TTL_S = 300;"),
    ).toEqual([]);
    expect(deliveryViolations('platform/config/push.ts', 'process.env.PUSH_X')).toEqual([]);
  });
});

// S3-15d1 (brainstorm §3.6; invariants 2, 7): the push.deliver runner and its repository never log
// nor take the platform role, never mask on their own (push-payload.ts does), and never rebuild the
// API's scope: recipients come only from liveRecipients + conversationVisible of realtime/recipients.
const DELIVERY = ['push-delivery.ts', 'push-delivery.repository.ts'];
const RECIPIENTS = /import\s*\{([^}]*)\}\s*from\s*'\.\.\/realtime\/recipients\.js'/;
const OWN_SCOPE =
  /\b(?:conversationAccessOf|findConversationInScope|scopePredicate|queueReachOf|queueCovers|liveSessionIds|loadEffectivePermissions|effectivePermissionsOf)\b/;
function deliverViolations(file: string, text: string): string[] {
  const found: string[] = [];
  if (/logger\.|console\./.test(text)) found.push('log');
  if (/withPlatform/.test(text)) found.push('platform');
  if (/chat\/content-mask/.test(text)) found.push('mask');
  if (OWN_SCOPE.test(text)) found.push('scope');
  if (file === 'push-delivery.ts') {
    const names = RECIPIENTS.exec(text)?.[1] ?? '';
    if (!/\bliveRecipients\b/.test(names) || !/\bconversationVisible\b/.test(names))
      found.push('recipients');
  }
  return found;
}
const RECIPIENTS_IMPORT =
  "import { conversationVisible, liveRecipients } from '../realtime/recipients.js';";
describe('push.deliver boundary (S3-15d1)', () => {
  it('holds over the runner and its repository', () => {
    for (const file of DELIVERY)
      expect(deliverViolations(file, readFileSync(new URL(file, dir), 'utf8')), file).toEqual([]);
  });
  it.each([
    ['push-delivery.repository.ts', 'deps.logger.warn(x)', 'log'],
    ['push-delivery.repository.ts', 'console.error(x)', 'log'],
    ['push-delivery.repository.ts', 'withPlatform((tx) => x)', 'platform'],
    ['push-delivery.repository.ts', "import { nameOf } from '../chat/content-mask.js';", 'mask'],
    ['push-delivery.repository.ts', 'conversationAccessOf(effective, userId)', 'scope'],
    ['push-delivery.ts', `${RECIPIENTS_IMPORT} logger.info(x)`, 'log'],
    ['push-delivery.ts', `${RECIPIENTS_IMPORT} await liveSessionIds(tx, pairs)`, 'scope'],
    [
      'push-delivery.ts',
      "import { liveRecipients } from '../realtime/recipients.js';",
      'recipients',
    ],
    ['push-delivery.ts', 'const visible = async () => true;', 'recipients'],
  ])('detects a forbidden sample in %s %#', (file, text, rule) => {
    expect(deliverViolations(file, text)).toEqual([rule]);
  });
  it('accepts the recipients import alone', () => {
    expect(deliverViolations('push-delivery.ts', RECIPIENTS_IMPORT)).toEqual([]);
  });
});

// S3-15d2 (US-PUSH-05; brainstorm §3.7; invariant 4): only the transactional ingest produces.
const PRODUCER = 'modules/chat/inbound/message-ingest.ts';
const enqueuesDelivery = (text: string) =>
  /\benqueue\(\s*tx\s*,\s*\{[^}]*type:\s*['"]push\.deliver['"]/s.test(text);
const forbiddenProducer = (path: string, text: string) =>
  path !== PRODUCER && enqueuesDelivery(text);
describe('push.deliver producer boundary (S3-15d2)', () => {
  it('has exactly one producer, the transactional message ingest', () => {
    const producers = allSources(src).filter((path) =>
      enqueuesDelivery(readFileSync(new URL(path, src), 'utf8')),
    );
    expect(producers).toEqual([PRODUCER]);
    for (const path of allSources(src))
      expect(forbiddenProducer(path, readFileSync(new URL(path, src), 'utf8')), path).toBe(false);
  });
  it('detects a forbidden producer sample outside ingest', () => {
    const sample =
      "await enqueue(tx, { tenantId, type: 'push.deliver', version: 1, data: { messageId } });";
    expect(forbiddenProducer('modules/chat/notes/mentions.ts', sample)).toBe(true);
    expect(forbiddenProducer(PRODUCER, sample)).toBe(false);
  });
});

// S3-15e1 (US-PUSH-03; brainstorm §3.7–8; invariants 1, 2): notification inserts enqueue in tx.
const missingNotificationPush = (text: string) =>
  /INSERT\s+INTO\s+notifications\b/i.test(text) &&
  !/\benqueueNotificationPush\(\s*tx\s*,/.test(text);
describe('notification push producer boundary (S3-15e1)', () => {
  it('every notification writer calls the shared enqueue helper', () => {
    const writers = allSources(src).filter((path) =>
      /INSERT\s+INTO\s+notifications\b/i.test(readFileSync(new URL(path, src), 'utf8')),
    );
    expect(writers.sort()).toEqual([
      'modules/booking/appointment-notify.ts',
      // S6-11b: the campaign.notify runner.
      'modules/campaign/campaign-notify.ts',
      'modules/chat/assignees/assignee-writes.ts',
      'modules/chat/notes/mentions.ts',
      // S3-16c: the sla.check runner (US-INB-14).
      'modules/chat/sla/sla-check.ts',
      // S8-13d: the inventory.alert job.
      'modules/inventory/inventory-alert.job.ts',
      // S5-10a: the shift.notify runner (permissions.md §7.4.5).
      'modules/shift/shift-notify.ts',
    ]);
    for (const path of writers)
      expect(missingNotificationPush(readFileSync(new URL(path, src), 'utf8')), path).toBe(false);
  });
  it('detects an insert without the helper, including an import alone', () => {
    const insert = 'await tx.execute(sql`INSERT INTO notifications (id) VALUES (${id})`)';
    expect(missingNotificationPush(insert)).toBe(true);
    expect(missingNotificationPush(`import { enqueueNotificationPush } from 'x'; ${insert}`)).toBe(
      true,
    );
    expect(missingNotificationPush(`${insert}; await enqueueNotificationPush(tx, id)`)).toBe(false);
  });
});
