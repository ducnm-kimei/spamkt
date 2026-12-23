// S32-02d: the customer balance ledger has ONE writer. Only customer-balance-ledger.repository.ts may
// INSERT `credit`, `grant` and `grant_close` rows into customer_payments; customer-billing.repository.ts
// (payments, reversals) must never write them; no other production file inserts into the table at all;
// and the audited service never runs an INSERT. Host test, no DB. `scan` is pure and tested on
// synthetic input (so the guard cannot pass vacuously); the real run walks the production sources.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const ROOTS = ['apps/api/src', 'packages/shared/src', 'apps/zalo-gateway/src'] as const;
const SKIP_DIRS = new Set(['node_modules', '.next']);

const BILLING = 'apps/api/src/modules/customer/billing/customer-billing.repository.ts';
const LEDGER = 'apps/api/src/modules/customer/billing/customer-balance-ledger.repository.ts';
const SERVICE = 'apps/api/src/modules/customer/billing/customer-balance-ledger.service.ts';

const SQL_INSERT = /INSERT\s+INTO\s+customer_payments/gi;
const ORM_INSERT = /\.insert\(\s*(schema\.)?customerPayments\b/;
const LEDGER_ONLY = [/'credit'/, /'grant'/, /'grant_close'/, /\bgrant_id\b/];

/**
 * The enclosing top-level function (from the previous `\n}\n` to the next) of every
 * `INSERT INTO customer_payments`: values may be built in a nested sql template before or after the
 * statement's own backticks (spendBalance builds its `credit` values first), so the window is the
 * whole function. Text without such a boundary yields the whole text.
 */
function insertStatements(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(SQL_INSERT)) {
    const at = match.index ?? 0;
    const start = text.lastIndexOf('\n}\n', at);
    const end = text.indexOf('\n}\n', at);
    out.push(text.slice(start === -1 ? 0 : start + 3, end === -1 ? undefined : end));
  }
  return out;
}

/** Violations of the single-writer rules over repo-relative path -> source text. */
export function scan(files: Record<string, string>): string[] {
  const problems: string[] = [];
  for (const [path, text] of Object.entries(files)) {
    const inserts = insertStatements(text);
    if ((inserts.length > 0 || ORM_INSERT.test(text)) && path !== BILLING && path !== LEDGER) {
      problems.push(`${path}: inserts into customer_payments outside the two repositories`);
    }
    if (path === BILLING) {
      for (const statement of inserts) {
        const bad = LEDGER_ONLY.find((pattern) => pattern.test(statement));
        if (bad !== undefined) {
          problems.push(`${path}: an insert writes a ledger-only value (${String(bad)})`);
        }
      }
    }
    if (path === LEDGER) {
      const wanted: [string, (s: string) => boolean][] = [
        ['credit', (s) => s.includes("'credit'")],
        ['grant', (s) => s.includes("'grant'") && !s.includes("'grant_close'")],
        ['grant_close', (s) => s.includes("'grant_close'")],
      ];
      for (const [kind, has] of wanted) {
        if (!inserts.some(has))
          problems.push(`${path}: no insert of a '${kind}' row (vacuous guard)`);
      }
    }
    if (path === SERVICE && /INSERT/i.test(text)) {
      problems.push(`${path}: the audited service must not contain an INSERT`);
    }
  }
  return problems;
}

function readSources(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const root of ROOTS) {
    const abs = join(REPO, root);
    if (!statSync(abs, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`scan root missing: ${root}`);
    }
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) walk(path);
          continue;
        }
        if (!entry.isFile() || /\.test\./.test(entry.name) || !/\.[cm]?[jt]sx?$/.test(entry.name)) {
          continue;
        }
        files[relative(REPO, path).split(sep).join('/')] = readFileSync(path, 'utf8');
      }
    };
    walk(abs);
  }
  return files;
}

const fn = (body: string) => `function f() {\n  ${body}\n}\n`;
const insert = (value: string) =>
  fn(`sql\`INSERT INTO customer_payments (kind) VALUES (${value})\``);
const LEDGER_TEXT = [`'credit'`, `'grant'`, `'grant_close'`].map(insert).join('');
const BILLING_TEXT = insert(`'payment'`);

describe('scan (synthetic input)', () => {
  const clean = { [LEDGER]: LEDGER_TEXT, [BILLING]: BILLING_TEXT, [SERVICE]: 'export class S {}' };

  it('accepts the expected layout', () => {
    expect(scan(clean)).toEqual([]);
  });

  it('rule 1: another file inserting a credit row fails', () => {
    const problems = scan({
      ...clean,
      'apps/api/src/modules/other/rogue.ts':
        "sql`INSERT INTO customer_payments (kind) VALUES ('credit')`",
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('rogue.ts');
  });

  it('rule 1: the drizzle insert form is caught too', () => {
    expect(
      scan({
        ...clean,
        'apps/api/src/x.ts': 'await tx.insert(schema.customerPayments).values(v);',
      }),
    ).toHaveLength(1);
    expect(
      scan({ ...clean, 'apps/api/src/y.ts': 'await tx.insert(customerPayments).values(v);' }),
    ).toHaveLength(1);
  });

  it('rule 2: the billing repository inserting credit, grant, grant_close or grant_id fails', () => {
    for (const value of ["'credit'", "'grant'", "'grant_close'", 'grant_id']) {
      const problems = scan({
        ...clean,
        [BILLING]: BILLING_TEXT + insert(`${value}, 1`),
      });
      expect(problems, value).toHaveLength(1);
      expect(problems[0]).toContain(BILLING);
    }
  });

  it('rule 2: a ledger value outside an insert statement is fine (a read)', () => {
    const text = BILLING_TEXT + fn("sql`SELECT 1 FROM customer_payments WHERE kind = 'credit'`;");
    expect(scan({ ...clean, [BILLING]: text })).toEqual([]);
  });

  it('rule 3: a ledger repository missing one of the three inserts fails', () => {
    const withoutClose = [`'credit'`, `'grant'`].map(insert).join('');
    const problems = scan({ ...clean, [LEDGER]: withoutClose });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("'grant_close'");
    expect(scan({ ...clean, [LEDGER]: '' })).toHaveLength(3);
  });

  it('rule 4: any INSERT in the service fails', () => {
    expect(
      scan({ ...clean, [SERVICE]: 'const q = sql`insert into customer_payments`;' }).length,
    ).toBeGreaterThan(0);
    expect(scan({ ...clean, [SERVICE]: 'const q = sql`INSERT INTO audit_logs`;' })).toHaveLength(1);
  });
});

describe('customer balance single writer (production sources)', () => {
  it('only the ledger repository inserts credit, grant and grant_close rows', () => {
    const files = readSources();
    expect(Object.keys(files)).toContain(LEDGER);
    expect(Object.keys(files)).toContain(BILLING);
    expect(Object.keys(files)).toContain(SERVICE);
    expect(scan(files)).toEqual([]);
  });
});
