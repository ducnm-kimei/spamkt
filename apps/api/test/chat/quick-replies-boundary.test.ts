// S3-08b: quick replies never reach the send path (CLAUDE.md invariant 6; US-INB-13), read from
// the source files on disk (no lint, no database; pattern of notes-boundary.test.ts): nothing under
// apps/api/src/modules/chat/quick-replies/ imports the send module, the queue platform, bullmq or
// the gateway, nor names the `message.send` job or calls `enqueue(`; and writes into quick_replies
// (raw INSERT or a Drizzle insert) appear only under chat/quick-replies/. Each rule fires on a
// sample.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SRC = 'apps/api/src';
const DIR = `${SRC}/modules/chat/quick-replies/`;
// Spelled in parts so this file never matches the repository's own greps.
const RAW_INSERT = new RegExp(['INSERT', 'INTO', 'quick_replies'].join('\\s+'), 'i');
const DRIZZLE_INSERT = new RegExp(['insert', '\\(\\s*quickReplies\\s*\\)'].join('\\s*'));
const IMPORT = /\b(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g;
const FORBIDDEN_IMPORTS: readonly (readonly [string, RegExp])[] = [
  ['send import', /(?:^|\/)send\//],
  ['queue import', /platform\/queue/],
  ['bullmq import', /^bullmq$/],
  ['gateway import', /gateway/],
];
const FORBIDDEN_TEXT: readonly (readonly [string, RegExp])[] = [
  ['send job', new RegExp(['message', 'send'].join('\\.'))],
  ['enqueue', /\benqueue\(/],
];

/** The violations of `text` when it is the file `path` (repository-relative, `/` separators). */
export function violations(path: string, text: string): string[] {
  const found: string[] = [];
  const inside = path.startsWith(DIR);
  if ((RAW_INSERT.test(text) || DRIZZLE_INSERT.test(text)) && !inside) {
    found.push('quick reply insert outside quick-replies');
  }
  if (!inside) return found;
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

describe('quick replies boundary', () => {
  it('holds for every source file of apps/api/src', () => {
    const files = sources(SRC);
    const mine = files.filter((f) => f.startsWith(DIR));
    expect(mine.length).toBeGreaterThanOrEqual(3);
    // Not vacuous: the repository really writes the table.
    expect(mine.some((f) => RAW_INSERT.test(readFileSync(join(ROOT, f), 'utf8')))).toBe(true);
    const broken = files.flatMap((path) =>
      violations(path, readFileSync(join(ROOT, path), 'utf8')).map((v) => `${path}: ${v}`),
    );
    expect(broken).toEqual([]);
  });

  it('fires on violating samples', () => {
    const own = `${DIR}x.ts`;
    const other = `${SRC}/modules/chat/x.ts`;
    const outside = 'quick reply insert outside quick-replies';
    const cases: [string, string, string][] = [
      [
        own,
        "import { queueOutboundMessage } from '../send/outbound.repository.js';",
        'send import',
      ],
      [own, "import { x } from '../../../platform/queue/queues.js';", 'queue import'],
      [own, "import { Queue } from 'bullmq';", 'bullmq import'],
      [own, "const m = await import('bullmq');", 'bullmq import'],
      [own, "import { GatewayClient } from '../gateway-client.js';", 'gateway import'],
      [own, `const job = '${['message', 'send'].join('.')}';`, 'send job'],
      [own, 'await queue.enqueue(job);', 'enqueue'],
      [other, 'await tx.execute(sql`INSERT INTO quick_replies (id) VALUES (1)`);', outside],
      [other, 'sql`insert   into\n quick_replies (id)`', outside],
      [other, 'await tx.insert(quickReplies).values(row);', outside],
      [other, 'await tx.insert( quickReplies ).values(row);', outside],
    ];
    for (const [path, text, rule] of cases) {
      expect([text, violations(path, text)]).toEqual([text, [rule]]);
    }
    expect(violations(own, 'sql`INSERT INTO quick_replies (id) VALUES (1)`')).toEqual([]);
    expect(violations(own, "import { AuditWriter } from '../../audit/audit-writer.js';")).toEqual(
      [],
    );
    expect(violations(other, "import { Queue } from 'bullmq';")).toEqual([]);
  });
});
