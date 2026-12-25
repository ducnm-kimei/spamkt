// Architecture test for the single send path (CLAUDE.md invariant 6, S2-14): the core's send
// processor is the only producer of gateway send commands and the gateway's SendCommandServer the
// only consumer. The key builders and the `zalo:send:` keyspace stay in the three files of that path,
// the core client is imported only by the send processor, and in the gateway only the command
// server (plus the documented exceptions) calls the supervisor's send. Reads sources from disk.
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const EXT = '{ts,tsx,mts,cts,js,jsx,mjs,cjs}';
const EXCLUDE = ['**/node_modules', '**/node_modules/**', '**/dist/**', '**/.next/**'];
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const sources = (pattern: string, tests = false) =>
  globSync(pattern, { cwd: root, exclude: EXCLUDE })
    .map((file) => file.split('\\').join('/'))
    .filter((file) => tests || !TEST_FILE.test(file))
    .sort();
const read = (file: string) => readFileSync(`${root}/${file}`, 'utf8');

/** The send-path keyspace: its key builders, the command prefix and the literal key prefix. */
const KEYSPACE =
  /\b(?:zaloSendCommandKey|zaloSendClaimKey|zaloSendReplyKey|ZALO_SEND_COMMAND_PREFIX)\b|zalo:send:/;
const KEYSPACE_FILES = [
  'apps/api/src/modules/chat/send/gateway-client.ts',
  'apps/zalo-gateway/src/supervisor/send-server.ts',
  'packages/shared/src/zalo-streams.ts',
];
/** Any static, dynamic or re-export import of the core gateway client. */
const CLIENT_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"`][^'"`]*\/gateway-client(?:\.[cm]?[jt]s)?['"`]/;
const CLIENT_IMPORTERS = ['apps/api/src/modules/chat/send/send.processor.ts'];
/** A call (or hand-out) of the gateway supervisor's send. */
const SUPERVISOR_SEND =
  /supervisor\.send\s*\(|\.send\.bind\(\s*supervisor\s*\)|\bsend:\s*supervisor\.send\b/;
const SUPERVISOR_SEND_FILES = [
  'apps/zalo-gateway/src/supervisor/send-server.ts', // the only production caller
  'apps/zalo-gateway/src/supervisor/runtime.ts', // binds it onto the DB runtime's facade
  'apps/zalo-gateway/src/main.ts', // type picks only (Pick<Supervisor, ... 'send'>)
  // Dev-only exception: the development page (NODE_ENV=development and ZALO_DEV_HTTP=true), still
  // rate-limited by the child's lane. To be removed once the inbox sends through the core.
  'apps/zalo-gateway/src/dev/server.ts',
];
const offenders = (files: string[], pattern: RegExp, allowed: string[]) =>
  files.filter((file) => pattern.test(read(file)) && !allowed.includes(file));

describe('single send path', () => {
  const runtime = sources(`{apps,packages}/**/src/**/*.${EXT}`);

  it('finds the sources it guards', () => {
    expect(runtime).toEqual(expect.arrayContaining(KEYSPACE_FILES));
  });

  it('keeps the send keyspace in the contract, the core client and the gateway server', () => {
    expect(offenders(runtime, KEYSPACE, KEYSPACE_FILES)).toEqual([]);
  });

  it('lets only the send processor import the core gateway client', () => {
    expect(offenders(runtime, CLIENT_IMPORT, CLIENT_IMPORTERS)).toEqual([]);
  });

  it('calls the supervisor send only from the command server and the documented exceptions', () => {
    const gateway = runtime.filter((file) => file.startsWith('apps/zalo-gateway/src/'));
    expect(gateway.length).toBeGreaterThan(0);
    expect(offenders(gateway, SUPERVISOR_SEND, SUPERVISOR_SEND_FILES)).toEqual([]);
  });

  it('keeps every send-path name out of apps/web, tests included', () => {
    const web = sources(`apps/web/**/*.${EXT}`, true);
    expect(web.length).toBeGreaterThan(0);
    const names = new RegExp(`${KEYSPACE.source}|gateway-client|sendThroughGateway`);
    expect(offenders(web, names, [])).toEqual([]);
  });

  it('the matchers flag synthetic offending sources', () => {
    const offending = [
      [KEYSPACE, "import { zaloSendClaimKey } from '@spamkt/shared';"],
      [KEYSPACE, "const key = 'zalo:send:cmd:' + id;"],
      [KEYSPACE, 'redis.rpush(ZALO_SEND_COMMAND_PREFIX + id, payload);'],
      [CLIENT_IMPORT, "import { sendThroughGateway } from './send/gateway-client.js';"],
      [CLIENT_IMPORT, "export * from '../chat/send/gateway-client.ts';"],
      [CLIENT_IMPORT, "const m = await import('./gateway-client.js');"],
      [SUPERVISOR_SEND, 'await this.#supervisor.send(command, attempt);'],
      [SUPERVISOR_SEND, 'const go = deps.send.bind(supervisor);'],
      [SUPERVISOR_SEND, 'return { send: supervisor.send };'],
    ] as const;
    for (const [pattern, code] of offending) expect(pattern.test(code), code).toBe(true);
    const harmless = [
      [KEYSPACE, "const key = zaloEventsStreamKey(id); // 'zalo:events:'"],
      [CLIENT_IMPORT, "import { x } from './gateway-clients.js';"],
      [SUPERVISOR_SEND, "type S = Pick<Supervisor, 'start' | 'send'>;"],
    ] as const;
    for (const [pattern, code] of harmless) expect(pattern.test(code), code).toBe(false);
  });
});

// No bypass of the send queue, statically (S2-19c, invariant 6): a staff or campaign row of
// `messages` (direction 'outbound') is written only by the outbound repository, in the transaction
// that also writes its `message.send` job, and only enqueue writes a `queue.job` outbox row. The
// dynamic side (each such row has exactly one job) is apps/api/test/chat/send-queue-guarantees.

/** Drops comments that start a line (prose: they may name what the code must not do). */
const stripComments = (source: string) =>
  source.replace(/^\s*\/\*[\s\S]*?\*\//gm, '').replace(/^\s*\/\/.*$/gm, '');
type Rule = (source: string) => boolean;
const flagged = (entries: readonly (readonly [string, string])[], rule: Rule, allowed: string[]) =>
  entries
    .filter(([file, source]) => rule(stripComments(source)) && !allowed.includes(file))
    .map(([file]) => file);

/** A write of a `messages` row: raw SQL or Drizzle. */
const MESSAGES_INSERT =
  /\bINSERT\s+INTO\s+(?:public\.)?"?messages"?(?=[\s(])|\.insert\(\s*messages\s*\)/i;
const OUTBOUND_REPOSITORY = 'apps/api/src/modules/chat/send/outbound.repository.ts';
/** Documented exception: the inbound writer (insertMessage: customer rows and the `other_device`
 * echo of a send made on the spa's phone). Its column list has neither external_message_id nor
 * send_status, so the CHECK messages_external_id_matches_origin refuses a staff/campaign row. */
const INBOUND_WRITER = 'apps/api/src/modules/chat/inbound/message.repository.ts';
const MESSAGES_WRITERS = [OUTBOUND_REPOSITORY, INBOUND_WRITER];
/** An INSERT of an outbox row that is a job (`queue.job`, JOB_EVENT_TYPE). */
const JOB_OUTBOX: Rule = (source) =>
  /\bINSERT\s+INTO\s+(?:public\.)?"?outbox_events"?(?=[\s(])|\.insert\(\s*outboxEvents\s*\)/i.test(
    source,
  ) && /\bJOB_EVENT_TYPE\b|['"`]queue\.job['"`]/.test(source);
const JOB_OUTBOX_WRITERS = ['apps/api/src/platform/queue/index.ts']; // enqueue
/** A `message.send` job handed to enqueue. */
const SEND_JOB_NAME = /['"`]message\.send['"`]/;
const SEND_JOB_ENQUEUE: Rule = (source) =>
  SEND_JOB_NAME.test(source) && /\benqueue\s*\(/.test(source);
const SEND_JOB_NAMED = [
  OUTBOUND_REPOSITORY, // the producer
  'apps/api/src/modules/chat/send/send.processor.ts', // its runner
  'packages/shared/src/queue.ts', // the job catalogue
];
const columnsOf = (source: string) =>
  [...source.matchAll(/\bINSERT\s+INTO\s+messages\s*\(([^)]*)\)/gi)].map((m) =>
    (m[1] ?? '').split(',').map((column) => column.trim()),
  );

describe('single send path: outbound rows and their send job', () => {
  const runtime = sources(`{apps,packages}/**/src/**/*.${EXT}`).map(
    (file) => [file, read(file)] as const,
  );
  const files = runtime.map(([file]) => file);

  it('finds the writers it guards', () => {
    expect(files).toEqual(
      expect.arrayContaining([...MESSAGES_WRITERS, ...JOB_OUTBOX_WRITERS, ...SEND_JOB_NAMED]),
    );
  });

  it('writes messages rows only in the outbound repository and the inbound writer', () => {
    expect(flagged(runtime, (s) => MESSAGES_INSERT.test(s), MESSAGES_WRITERS)).toEqual([]);
    // The outbound repository writes the staff row (and its job in the same function).
    const outbound = stripComments(read(OUTBOUND_REPOSITORY));
    expect(outbound).toMatch(/INSERT INTO messages[^`]*'outbound', \$\{origin\}/);
    // The inbound writer cannot write a staff/campaign row: no external id, no send status.
    const inbound = columnsOf(stripComments(read(INBOUND_WRITER)));
    expect(inbound.length).toBeGreaterThan(0);
    for (const columns of inbound) {
      expect(columns).toContain('origin');
      expect(columns).not.toContain('external_message_id');
      expect(columns).not.toContain('send_status');
    }
    expect(read('apps/api/src/db/schema/index.ts')).toMatch(
      /'messages_external_id_matches_origin',\s*sql`\(\$\{t\.origin\} IN \('staff', 'campaign', 'system'\)\) = \(\$\{t\.externalMessageId\} IS NOT NULL\)`/,
    );
  });

  it('writes queue.job rows only in enqueue, and message.send jobs only in the repository', () => {
    expect(flagged(runtime, JOB_OUTBOX, JOB_OUTBOX_WRITERS)).toEqual([]);
    expect(flagged(runtime, SEND_JOB_ENQUEUE, [OUTBOUND_REPOSITORY])).toEqual([]);
    expect(flagged(runtime, (s) => SEND_JOB_NAME.test(s), SEND_JOB_NAMED)).toEqual([]);
    expect(SEND_JOB_ENQUEUE(stripComments(read(OUTBOUND_REPOSITORY)))).toBe(true);
  });

  it('the matchers flag synthetic offending sources', () => {
    const file = 'apps/api/src/modules/campaign/dispatch.ts';
    const insert: Rule = (s) => MESSAGES_INSERT.test(s);
    const offending: [Rule, string, string[]][] = [
      [
        insert,
        "await tx.execute(sql`INSERT INTO messages (id, origin) VALUES ($1, 'campaign')`);",
        MESSAGES_WRITERS,
      ],
      [insert, 'await tx.execute(sql`insert into "messages"(id) values ($1)`);', MESSAGES_WRITERS],
      [insert, 'await tx.insert(messages).values(row);', MESSAGES_WRITERS],
      [
        JOB_OUTBOX,
        'sql`INSERT INTO outbox_events (id, event_type) VALUES ($1, JOB_EVENT_TYPE)`',
        JOB_OUTBOX_WRITERS,
      ],
      [
        JOB_OUTBOX,
        "sql`INSERT INTO outbox_events (id, event_type) VALUES ($1, 'queue.job')`",
        JOB_OUTBOX_WRITERS,
      ],
      [
        SEND_JOB_ENQUEUE,
        "await enqueue(tx, { type: 'message.send', version: 1, data }, ref);",
        [OUTBOUND_REPOSITORY],
      ],
    ];
    for (const [rule, source, allowed] of offending) {
      expect(flagged([[file, source]], rule, allowed), source).toEqual([file]);
      // The same source in an allowed file passes: the list is what lets it through.
      expect(flagged([[allowed[0]!, source]], rule, allowed), source).toEqual([]);
    }
    const harmless: [Rule, string][] = [
      [insert, 'sql`INSERT INTO message_keys (id) VALUES ($1)`'],
      [insert, 'sql`INSERT INTO messages_archive (id) VALUES ($1)`'],
      [insert, 'sql`SELECT id FROM messages WHERE id = $1`'],
      [insert, '// never INSERT INTO messages here\nconst a = 1;'],
      [insert, '/* INSERT INTO messages (id) */\nconst a = 1;'],
      [JOB_OUTBOX, "sql`INSERT INTO outbox_events (id, event_type) VALUES ($1, 'chat.event')`"],
      [SEND_JOB_ENQUEUE, "await enqueue(tx, { type: 'media.download', version: 1, data });"],
      [SEND_JOB_ENQUEUE, "const handlers = { 'message.send': { 1: runner } };"],
    ];
    for (const [rule, source] of harmless)
      expect(flagged([[file, source]], rule, []), source).toEqual([]);
    expect(columnsOf('sql`INSERT INTO messages (id, origin, send_status) VALUES (1)`')).toEqual([
      ['id', 'origin', 'send_status'],
    ]);
  });
});

// S3-06a (US-INB-09; permissions.md §7.1 items 2b-2d; CLAUDE.md invariants 3, 6): the first-reply
// self-assignment runs only inside the single send path (the outbound repository, in the send's
// transaction) and when staff open a conversation (the outreach repository), and every write of
// `customer_assignees` lives in one file (lock the customer first, audit in the same transaction:
// erd.md decisions 21, 22).
const ASSIGNEE_WRITES = 'apps/api/src/modules/chat/assignees/assignee-writes.ts';
const AUTO_ASSIGN = /\bautoAssignFirstReply\b/;
// S34-01a: opening a customer's conversation makes the opener the `sale` as well (decision W2 of
// docs/plan/decisions/2026-12-25-staff-zalo-outreach.md), in the opening's transaction.
const OUTREACH_REPOSITORY = 'apps/api/src/modules/chat/outreach/outreach.repository.ts';
const AUTO_ASSIGN_FILES = [ASSIGNEE_WRITES, OUTBOUND_REPOSITORY, OUTREACH_REPOSITORY];
const ASSIGNEES_WRITE: Rule = (source) =>
  /\b(?:INSERT\s+INTO|DELETE\s+FROM)\s+(?:public\.)?"?customer_assignees"?(?=[\s(;`])/i.test(
    source,
  ) || /\.(?:insert|delete)\(\s*customerAssignees\s*\)/.test(source);

describe('first-reply self-assignment and assignee writes', () => {
  const runtime = sources(`apps/api/src/**/*.${EXT}`).map((file) => [file, read(file)] as const);
  const files = runtime.map(([file]) => file);

  it('finds the files it guards', () => {
    expect(files).toEqual(expect.arrayContaining(AUTO_ASSIGN_FILES));
  });

  it('names autoAssignFirstReply only where it is defined and in the outbound and outreach repositories', () => {
    expect(flagged(runtime, (s) => AUTO_ASSIGN.test(s), AUTO_ASSIGN_FILES)).toEqual([]);
    expect(stripComments(read(ASSIGNEE_WRITES))).toMatch(
      /export async function autoAssignFirstReply\b/,
    );
    for (const file of [OUTBOUND_REPOSITORY, OUTREACH_REPOSITORY])
      expect(stripComments(read(file)), file).toMatch(/\bautoAssignFirstReply\s*\(/);
  });

  it('writes customer_assignees only in assignee-writes.ts', () => {
    expect(flagged(runtime, ASSIGNEES_WRITE, [ASSIGNEE_WRITES])).toEqual([]);
    expect(ASSIGNEES_WRITE(stripComments(read(ASSIGNEE_WRITES)))).toBe(true);
  });

  it('the matchers flag synthetic offending sources', () => {
    const file = 'apps/api/src/modules/chat/inbox.service.ts';
    const offending: [Rule, string, string[]][] = [
      [
        (s) => AUTO_ASSIGN.test(s),
        'await autoAssignFirstReply(tx, audit, input);',
        AUTO_ASSIGN_FILES,
      ],
      [
        (s) => AUTO_ASSIGN.test(s),
        "import { autoAssignFirstReply } from './assignees/assignee-writes.js';",
        AUTO_ASSIGN_FILES,
      ],
      [
        ASSIGNEES_WRITE,
        'sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES (1)`',
        [ASSIGNEE_WRITES],
      ],
      [
        ASSIGNEES_WRITE,
        'sql`delete from "customer_assignees" where user_id = $1`',
        [ASSIGNEE_WRITES],
      ],
      [ASSIGNEES_WRITE, 'await tx.insert(customerAssignees).values(row);', [ASSIGNEE_WRITES]],
      [ASSIGNEES_WRITE, 'await tx.delete(customerAssignees).where(w);', [ASSIGNEE_WRITES]],
    ];
    for (const [rule, source, allowed] of offending) {
      expect(flagged([[file, source]], rule, allowed), source).toEqual([file]);
      expect(flagged([[allowed[0]!, source]], rule, allowed), source).toEqual([]);
    }
    const harmless: [Rule, string][] = [
      [ASSIGNEES_WRITE, 'sql`SELECT 1 FROM customer_assignees a WHERE a.kind = $1`'],
      [ASSIGNEES_WRITE, 'sql`INSERT INTO customer_assignee_events (id) VALUES ($1)`'],
      [ASSIGNEES_WRITE, '// never DELETE FROM customer_assignees here\nconst a = 1;'],
      [(s) => AUTO_ASSIGN.test(s), 'const autoAssignFirstReplyCount = 1;'],
    ];
    for (const [rule, source] of harmless)
      expect(flagged([[file, source]], rule, []), source).toEqual([]);
  });
});

// Portal verification codes (S11-04c, invariants 5, 6, 7): a second, narrower send path. Its keyspace
// (`zalo:verify:`) lives in the contract, the gateway's command server and the core delivery client;
// only the code dispatcher imports that client, and in the gateway only the DB runtime hands the
// supervisor's `sendVerification` to the server. No client of the web apps may name any of it.
const VERIFY_KEYSPACE =
  /\b(?:zaloVerify(?:Command|Claim|Reply)Key|parseZaloVerifyCommandKey|ZALO_VERIFY_COMMAND_PREFIX)\b|zalo:verify:/;
const VERIFY_CLIENT = 'apps/api/src/modules/portal/auth/code-delivery.client.ts';
const VERIFY_KEYSPACE_FILES = [
  'packages/shared/src/zalo-streams.ts',
  'apps/zalo-gateway/src/supervisor/send-server.ts',
  VERIFY_CLIENT,
];
const VERIFY_CLIENT_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"`][^'"`]*\/code-delivery\.client(?:\.[cm]?[jt]s)?['"`]/;
const VERIFY_CLIENT_IMPORTERS = [
  'apps/api/src/modules/portal/auth/remote-code-dispatcher.ts',
  'apps/api/src/modules/portal/staff/conversation-portal-code.service.ts',
];
const SUPERVISOR_VERIFY = /supervisor\.sendVerification\s*\(/;
const SUPERVISOR_VERIFY_FILES = ['apps/zalo-gateway/src/supervisor/runtime.ts'];

describe('portal verification send path', () => {
  const runtime = sources(`{apps,packages}/**/src/**/*.${EXT}`);

  it('finds the sources it guards', () => {
    expect(runtime).toEqual(
      expect.arrayContaining([...VERIFY_KEYSPACE_FILES, ...VERIFY_CLIENT_IMPORTERS]),
    );
    expect(runtime).toEqual(expect.arrayContaining(SUPERVISOR_VERIFY_FILES));
  });

  it('keeps the verify keyspace in the contract, the gateway server and the core client', () => {
    expect(offenders(runtime, VERIFY_KEYSPACE, VERIFY_KEYSPACE_FILES)).toEqual([]);
  });

  it('lets only the remote code dispatcher and the conversation code service import the core delivery client', () => {
    expect(offenders(runtime, VERIFY_CLIENT_IMPORT, VERIFY_CLIENT_IMPORTERS)).toEqual([]);
  });

  it('calls the supervisor sendVerification only from the DB runtime', () => {
    const gateway = runtime.filter((file) => file.startsWith('apps/zalo-gateway/src/'));
    expect(gateway.length).toBeGreaterThan(0);
    expect(offenders(gateway, SUPERVISOR_VERIFY, SUPERVISOR_VERIFY_FILES)).toEqual([]);
  });

  it('keeps every verify-path name out of apps/web, tests included', () => {
    const web = sources(`apps/web/**/*.${EXT}`, true);
    expect(web.length).toBeGreaterThan(0);
    const names = new RegExp(
      `${VERIFY_KEYSPACE.source}|code-delivery\\.client|deliverCode|sendVerification`,
    );
    expect(offenders(web, names, [])).toEqual([]);
  });

  it('the matchers flag synthetic offending sources', () => {
    const offending = [
      [VERIFY_KEYSPACE, "import { zaloVerifyCommandKey } from '@spamkt/shared';"],
      [VERIFY_KEYSPACE, 'const key = zaloVerifyClaimKey(account, id);'],
      [VERIFY_KEYSPACE, 'const key = zaloVerifyReplyKey(account, id);'],
      [VERIFY_KEYSPACE, 'const id = parseZaloVerifyCommandKey(key);'],
      [VERIFY_KEYSPACE, 'redis.rpush(ZALO_VERIFY_COMMAND_PREFIX + id, payload);'],
      [VERIFY_KEYSPACE, "const key = 'zalo:verify:cmd:' + id;"],
      [VERIFY_CLIENT_IMPORT, "import { deliverCode } from './auth/code-delivery.client.js';"],
      [VERIFY_CLIENT_IMPORT, "export * from '../portal/auth/code-delivery.client.ts';"],
      [VERIFY_CLIENT_IMPORT, "const m = await import('./code-delivery.client.js');"],
      [SUPERVISOR_VERIFY, 'await supervisor.sendVerification(v);'],
      [SUPERVISOR_VERIFY, 'send: (v) => supervisor.sendVerification (v),'],
    ] as const;
    for (const [pattern, code] of offending) expect(pattern.test(code), code).toBe(true);
    const harmless = [
      [VERIFY_KEYSPACE, "const key = zaloSendCommandKey(id); // 'zalo:send:'"],
      [VERIFY_KEYSPACE, 'const key = zaloLookupCommandKey(id);'],
      [VERIFY_CLIENT_IMPORT, "import { x } from './code-delivery.clients.js';"],
      [SUPERVISOR_VERIFY, "type S = Pick<Supervisor, 'start' | 'sendVerification'>;"],
      [SUPERVISOR_VERIFY, 'await this.#d.supervisor.send(command, attempt);'],
    ] as const;
    for (const [pattern, code] of harmless) expect(pattern.test(code), code).toBe(false);
  });
});
