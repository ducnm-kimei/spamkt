// S3-13a (brainstorm §3.9-3.10; CLAUDE.md invariants 2, 7, 8): the timeline core never knows a
// source, and nothing under customer/timeline/ writes, logs, audits or reads a sensitive column,
// read from the source files on disk (no lint, no database; pattern of chat/notes-boundary.test.ts).
// The core (timeline-source.ts, timeline.service.ts) and the customer controller never import a
// `*.source.ts` or `*-sources.ts` file; only timeline/sources.ts (the registry) does. Each rule
// fires on a sample.
// S3-13b (brainstorm §2 D1; invariant 8): audit_logs is read in the customer module only by
// timeline/profile-changes.source.ts, and that file names explicit fields only: never the request
// context columns, never a whole before/after document.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const CUSTOMER = 'apps/api/src/modules/customer';
const TIMELINE = `${CUSTOMER}/timeline/`;
const REGISTRY = `${TIMELINE}sources.ts`;
const IMPORT = /\b(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g;
// A `*.source.ts` file, or a `*-sources.ts` file of several sources (S3-13b/c).
const SOURCE_IMPORT = /(?:\.source|-sources)(?:\.[cm]?[jt]s)?$/;
const AUDIT_READER = `${TIMELINE}profile-changes.source.ts`;
const AUDIT_TABLE = new RegExp(['audit', '_logs'].join(''));
const AUDIT_FIELDS: readonly (readonly [string, RegExp])[] = [
  ['audit request context', /\b(?:ip|device|request_id)\b/],
  ['whole audit document', /\ba\.(?:before|after)\s*(?:,|AS\b|FROM\b)/i],
];
// Spelled in parts so this file never matches the repository's own greps.
const FORBIDDEN_TEXT: readonly (readonly [string, RegExp])[] = [
  ['insert', new RegExp(['\\bINS', 'ERT\\b'].join(''), 'i')],
  ['update', new RegExp(['\\bUPD', 'ATE\\b'].join(''), 'i')],
  ['delete', new RegExp(['\\bDEL', 'ETE\\b'].join(''), 'i')],
  ['logger', new RegExp(['log', 'ger'].join(''), 'i')],
  ['console', new RegExp(['cons', 'ole\\.'].join(''))],
  ['audit', new RegExp(['audit', '\\.record'].join(''))],
  ['encrypted column', new RegExp(['_e', 'nc\\b'].join(''))],
  ['storage key', new RegExp(['storage', '_key'].join(''))],
];

/** The violations of `text` when it is the file `path` (repository-relative, `/` separators). */
export function violations(path: string, text: string): string[] {
  const found: string[] = [];
  if (path !== REGISTRY) {
    for (const [, spec] of text.matchAll(IMPORT))
      if (SOURCE_IMPORT.test(spec!)) found.push('source import outside the registry');
  }
  if (path.startsWith(TIMELINE))
    for (const [rule, pattern] of FORBIDDEN_TEXT) if (pattern.test(text)) found.push(rule);
  if (path !== AUDIT_READER && AUDIT_TABLE.test(text)) found.push('audit table');
  if (path === AUDIT_READER)
    for (const [rule, pattern] of AUDIT_FIELDS) if (pattern.test(text)) found.push(rule);
  return found;
}

function files(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...files(path));
    else if (/\.[cm]?[jt]s$/.test(entry.name)) out.push(path);
  }
  return out;
}
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

describe('customer timeline boundary', () => {
  it('holds for every source file of the customer module', () => {
    const all = files(CUSTOMER);
    const timeline = all.filter((f) => f.startsWith(TIMELINE));
    for (const core of ['timeline-source.ts', 'timeline.service.ts', 'sources.ts'])
      expect(timeline).toContain(`${TIMELINE}${core}`);
    expect(all).toContain(`${CUSTOMER}/customer.controller.ts`);
    // Not vacuous: there is a source, and the registry imports it.
    expect(timeline.some((f) => f.endsWith('.source.ts'))).toBe(true);
    expect([...read(REGISTRY).matchAll(IMPORT)].some(([, s]) => SOURCE_IMPORT.test(s!))).toBe(true);
    // Not vacuous (S3-13b): the one audit reader exists and reads the audit table.
    expect(all).toContain(AUDIT_READER);
    expect(AUDIT_TABLE.test(read(AUDIT_READER))).toBe(true);
    const broken = all.flatMap((path) => violations(path, read(path)).map((v) => `${path}: ${v}`));
    expect(broken).toEqual([]);
  });

  it('fires on violating samples', () => {
    const core = `${TIMELINE}timeline.service.ts`;
    const controller = `${CUSTOMER}/customer.controller.ts`;
    const source = `${TIMELINE}x.source.ts`;
    const cases: [string, string, string][] = [
      [
        core,
        "import { customerNotesSource } from './customer-notes.source.js';",
        'source import outside the registry',
      ],
      [
        controller,
        "import { a } from './timeline/customer-notes.source.js';",
        'source import outside the registry',
      ],
      [
        `${TIMELINE}timeline-source.ts`,
        "const m = await import('./x.source.ts');",
        'source import outside the registry',
      ],
      [
        core,
        "import { conversationDaySource } from './chat-sources.js';",
        'source import outside the registry',
      ],
      [
        controller,
        "import { mergeSource } from './timeline/profile-sources.ts';",
        'source import outside the registry',
      ],
      [source, 'sql`INS' + 'ERT INTO customer_notes (id) VALUES (1)`', 'insert'],
      [source, 'sql`upd' + 'ate customer_notes SET body = 1`', 'update'],
      [source, 'sql`DEL' + 'ETE FROM customer_notes`', 'delete'],
      [source, 'this.log' + 'ger.info(x)', 'logger'],
      [source, 'cons' + 'ole.log(x)', 'console'],
      [source, 'await this.audit' + '.record(tx, e)', 'audit'],
      [source, 'sql`SELECT body_e' + 'nc FROM customer_clinical_notes`', 'encrypted column'],
      [source, 'sql`SELECT storage' + '_key FROM customer_clinical_photos`', 'storage key'],
      [source, 'sql`SELECT a.id FROM audit' + '_logs a`', 'audit table'],
      [`${CUSTOMER}/customer.service.ts`, 'sql`FROM audit' + '_logs`', 'audit table'],
      [AUDIT_READER, 'sql`SELECT a.ip FROM x`', 'audit request context'],
      [AUDIT_READER, 'sql`SELECT a.device FROM x`', 'audit request context'],
      [AUDIT_READER, 'sql`SELECT a.request_id FROM x`', 'audit request context'],
      [AUDIT_READER, 'sql`SELECT a.before, a.id FROM x`', 'whole audit document'],
      [AUDIT_READER, 'sql`SELECT a.after AS "after" FROM x`', 'whole audit document'],
      [AUDIT_READER, 'sql`SELECT a.after FROM x`', 'whole audit document'],
    ];
    for (const [path, text, rule] of cases)
      expect([text, violations(path, text)]).toEqual([text, [rule]]);
    expect(
      violations(REGISTRY, "import { customerNotesSource } from './customer-notes.source.js';"),
    ).toEqual([]);
    expect(violations(REGISTRY, "import { mergeSource } from './profile-sources.js';")).toEqual([]);
    // The core's own module and the registry itself are no source file.
    expect(violations(core, "import { itemAt } from './timeline-source.js';")).toEqual([]);
    const registryImport = "import { TIMELINE_SOURCES } from './timeline/sources.js';";
    expect(violations(controller, registryImport)).toEqual([]);
    expect(
      violations(`${CUSTOMER}/customer-write.service.ts`, 'sql`UPD' + 'ATE customers`'),
    ).toEqual([]);
    expect(violations(source, 'sql`SELECT n.updated_at FROM customer_notes n`')).toEqual([]);
    expect(
      violations(AUDIT_READER, 'sql`SELECT a.after->>\'tier\' AS "toTier" FROM audit' + '_logs a`'),
    ).toEqual([]);
  });
});

// S3-13c (brainstorm §3.4; invariants 2, 6): the chat sources read conversations through the
// inbox's own scope predicate and nothing of the send path; the conversations table is never
// aliased (CONVERSATION_VIEW names its columns), and only this file applies the chat predicate.
const CHAT_SOURCES = `${TIMELINE}chat-sources.ts`;
const CHAT_IMPORTS = new Set(['../../chat/conversation-scope.js', '../../chat/content-mask.js']);
const CHAT_FORBIDDEN = /(?:chat\/send|platform\/queue|inbox\.service)/;
const ALIASED = /\b(?:FROM|JOIN)\s+conversations\s+(?!ON\b|WHERE\b|JOIN\b)[a-z]+\b/i;

/** The violations of a timeline file's chat reads (`path` as in violations()). */
export function chatViolations(path: string, text: string): string[] {
  const found: string[] = [];
  for (const [, spec] of text.matchAll(IMPORT)) {
    if (CHAT_FORBIDDEN.test(spec!)) found.push('send path import');
    else if (spec!.includes('/chat/') && !CHAT_IMPORTS.has(spec!)) found.push('chat import');
  }
  if (path !== CHAT_SOURCES && /conversationScopeWhere/.test(text)) found.push('chat scope');
  if (ALIASED.test(text)) found.push('aliased conversations');
  return found;
}

describe('customer timeline chat sources (S3-13c)', () => {
  it('read only, through the inbox scope, nothing of the send path', () => {
    const timeline = files(CUSTOMER).filter((f) => f.startsWith(TIMELINE));
    expect(timeline).toContain(CHAT_SOURCES);
    const text = read(CHAT_SOURCES);
    // Not vacuous: the file reads, applies the chat predicate and is in the registry.
    expect(text).toMatch(/\bSELECT\b/);
    expect(text).toContain('conversationScopeWhere(');
    expect(read(REGISTRY)).toContain('./chat-sources.js');
    expect(violations(CHAT_SOURCES, text)).toEqual([]);
    const broken = timeline.flatMap((p) => chatViolations(p, read(p)).map((v) => `${p}: ${v}`));
    expect(broken).toEqual([]);
  });

  it('fires on violating samples', () => {
    const other = `${TIMELINE}x.source.ts`;
    const cases: [string, string, string][] = [
      [CHAT_SOURCES, "import { s } from '../../chat/send/send.service.js';", 'send path import'],
      [CHAT_SOURCES, "import { q } from '../../../platform/queue/index.js';", 'send path import'],
      [CHAT_SOURCES, "import { i } from '../../chat/inbox.service.js';", 'send path import'],
      [CHAT_SOURCES, "import { r } from '../../chat/inbox.repository.js';", 'chat import'],
      [other, 'sql`${conversationScopeWhere(a)}`', 'chat scope'],
      [CHAT_SOURCES, 'sql`SELECT c.id FROM conversations c`', 'aliased conversations'],
      [CHAT_SOURCES, 'sql`FROM x JOIN conversations cv ON true`', 'aliased conversations'],
    ];
    for (const [path, text, rule] of cases)
      expect([text, chatViolations(path, text)]).toEqual([text, [rule]]);
    expect(
      chatViolations(
        CHAT_SOURCES,
        'sql`FROM internal_notes n JOIN conversations ON conversations.id = n.conversation_id`',
      ),
    ).toEqual([]);
    expect(chatViolations(CHAT_SOURCES, 'sql`FROM conversations WHERE true`')).toEqual([]);
  });
});

// S3-13d (US-CUS-07; brainstorm §3.8, §6.4; invariant 7): the clinical source selects ids and
// instants only. It names no encrypted column, storage key or author column, never checks or
// reads consent, never records a clinical view, never decrypts and never imports platform crypto.
// Spelled in parts so this file never matches the repository's own greps.
const CLINICAL_SOURCE = `${TIMELINE}clinical.source.ts`;
const CLINICAL_FORBIDDEN: readonly (readonly [string, RegExp])[] = [
  ['encrypted column', new RegExp(['_e', 'nc'].join(''))],
  ['storage key', new RegExp(['storage', '_key'].join(''))],
  ['author column', new RegExp(['author', '_user_id'].join(''))],
  ['uploader column', new RegExp(['uploaded', '_by'].join(''))],
  ['updater column', new RegExp(['updated', '_by'].join(''))],
  ['clinical view audit', new RegExp(['clinical', '_viewed'].join(''))],
  ['consent', new RegExp(['con', 'sents'].join(''))],
  ['decrypt', new RegExp(['de', 'crypt'].join(''), 'i')],
];

/** The violations of the clinical source's text. */
export function clinicalViolations(text: string): string[] {
  const found: string[] = [];
  for (const [rule, pattern] of CLINICAL_FORBIDDEN) if (pattern.test(text)) found.push(rule);
  for (const [, spec] of text.matchAll(IMPORT))
    if (spec!.includes('platform/crypto')) found.push('crypto import');
  return found;
}

describe('customer timeline clinical source (S3-13d)', () => {
  it('reads ids and instants of the three clinical tables only', () => {
    const timeline = files(CUSTOMER).filter((f) => f.startsWith(TIMELINE));
    expect(timeline).toContain(CLINICAL_SOURCE);
    const text = read(CLINICAL_SOURCE);
    // Not vacuous: the file reads the three tables, applies the clinical scope, is registered.
    for (const table of [
      'customer_clinical_notes',
      'customer_clinical_photos',
      'customer_clinical_profiles',
    ])
      expect(text).toContain(table);
    expect(text).toContain("'customer.clinical.view'");
    expect(text).toContain('scopePredicate(CUSTOMER_RESOURCE');
    expect(read(REGISTRY)).toContain('./clinical.source.js');
    expect(violations(CLINICAL_SOURCE, text)).toEqual([]);
    expect(clinicalViolations(text)).toEqual([]);
  });

  it('fires on violating samples', () => {
    const cases: [string, string][] = [
      ['sql`SELECT body_e' + 'nc FROM customer_clinical_notes`', 'encrypted column'],
      ['sql`SELECT allergies_e' + 'nc FROM x`', 'encrypted column'],
      ['sql`SELECT storage' + '_key FROM customer_clinical_photos`', 'storage key'],
      ['sql`SELECT author' + '_user_id FROM customer_clinical_notes`', 'author column'],
      ['sql`SELECT uploaded' + '_by FROM customer_clinical_photos`', 'uploader column'],
      ['sql`SELECT updated' + '_by FROM customer_clinical_profiles`', 'updater column'],
      ["const a = 'customer.clinical" + "_viewed';", 'clinical view audit'],
      ['sql`SELECT 1 FROM con' + 'sents`', 'consent'],
      ['await crypto.de' + 'crypt(x)', 'decrypt'],
      ["import { C } from '../../../platform/crypto/crypto.service.js';", 'crypto import'],
    ];
    for (const [text, rule] of cases)
      expect([text, clinicalViolations(text)]).toEqual([text, [rule]]);
    expect(
      clinicalViolations('sql`SELECT id::text, updated_at FROM customer_clinical_profiles`'),
    ).toEqual([]);
  });
});
