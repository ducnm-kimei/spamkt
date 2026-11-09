// S3-07a: internal notes never reach the send path (CLAUDE.md invariant 6; erd.md decision 26),
// read from the source files on disk (no lint, no database; pattern of realtime-boundary.test.ts):
// nothing under apps/api/src/modules/chat/notes/ imports the send module, the queue platform,
// bullmq or the gateway client, nor names the `message.send` job or calls `enqueue(`; and
// `INSERT INTO internal_notes` appears only under chat/notes/ in apps/api/src. Each rule fires on
// a sample.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SRC = 'apps/api/src';
const NOTES_DIR = `${SRC}/modules/chat/notes/`;
// Spelled in parts so this file never matches the repository's own greps.
const NOTE_INSERT = new RegExp(['INSERT', 'INTO', 'internal_notes'].join('\\s+'), 'i');
const IMPORT = /\b(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g;
const FORBIDDEN_IMPORTS: readonly (readonly [string, RegExp])[] = [
  ['send import', /(?:^|\/)send\//],
  ['queue import', /platform\/queue/],
  ['bullmq import', /^bullmq$/],
  ['gateway import', /gateway-client/],
];
const FORBIDDEN_TEXT: readonly (readonly [string, RegExp])[] = [
  ['send job', new RegExp(['message', 'send'].join('\\.'))],
  ['enqueue', /\benqueue\(/],
];

/** The violations of `text` when it is the file `path` (repository-relative, `/` separators). */
export function violations(path: string, text: string): string[] {
  const found: string[] = [];
  const notes = path.startsWith(NOTES_DIR);
  if (NOTE_INSERT.test(text) && !notes) found.push('note insert outside notes');
  if (!notes) return found;
  for (const [, spec] of text.matchAll(IMPORT)) {
    for (const [rule, pattern] of FORBIDDEN_IMPORTS) if (pattern.test(spec!)) found.push(rule);
  }
  for (const [rule, pattern] of FORBIDDEN_TEXT) if (pattern.test(text)) found.push(rule);
  return found;
}

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...sources(path));
    else if (/\.[cm]?[jt]s$/.test(entry.name)) out.push(path);
  }
  return out;
}

describe('internal notes boundary', () => {
  it('holds for every source file of apps/api/src', () => {
    const files = sources(SRC);
    const notes = files.filter((f) => f.startsWith(NOTES_DIR));
    expect(notes.length).toBeGreaterThanOrEqual(3);
    // Not vacuous: the notes repository really writes the table.
    expect(notes.some((f) => NOTE_INSERT.test(readFileSync(join(ROOT, f), 'utf8')))).toBe(true);
    const broken = files.flatMap((path) =>
      violations(path, readFileSync(join(ROOT, path), 'utf8')).map((v) => `${path}: ${v}`),
    );
    expect(broken).toEqual([]);
  });

  it('fires on violating samples', () => {
    const note = `${NOTES_DIR}x.ts`;
    const other = `${SRC}/modules/chat/x.ts`;
    const cases: [string, string, string][] = [
      [
        note,
        "import { queueOutboundMessage } from '../send/outbound.repository.js';",
        'send import',
      ],
      [note, "import { x } from '../../../platform/queue/queues.js';", 'queue import'],
      [note, "import { Queue } from 'bullmq';", 'bullmq import'],
      [note, "const m = await import('bullmq');", 'bullmq import'],
      [note, "import { GatewayClient } from '../gateway-client.js';", 'gateway import'],
      [note, `const job = '${['message', 'send'].join('.')}';`, 'send job'],
      [note, 'await queue.enqueue(job);', 'enqueue'],
      [
        other,
        'await tx.execute(sql`INSERT INTO internal_notes (id) VALUES (1)`);',
        'note insert outside notes',
      ],
      [other, 'sql`insert   into\n internal_notes (id)`', 'note insert outside notes'],
    ];
    for (const [path, text, rule] of cases) {
      expect([text, violations(path, text)]).toEqual([text, [rule]]);
    }
    expect(violations(note, 'sql`INSERT INTO internal_notes (id) VALUES (1)`')).toEqual([]);
    expect(violations(note, "import { writeChatEvent } from '../chat-events.js';")).toEqual([]);
    expect(violations(other, "import { Queue } from 'bullmq';")).toEqual([]);
  });
});
