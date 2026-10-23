// Post-migration catalog gate (S1-01c, CLAUDE.md invariants 1, 3 and 8): `make migrate` and
// `make test-db` run it after migrations and audit partition maintenance, against the database they
// just migrated. Same reader (CATALOG_SQL), validator and contracts as test/db/rls-safety.test.ts
// and the rollback fixtures. Plain Node (type stripping), no Vitest, no driver and no credentials:
// it writes the SQL and validates psql's output, so spa_migrator's password stays in the migrate
// service's psql. Runtime roles are evaluated by name; the connected migrator is not checked.
//
//   node db-catalog-check.ts sql    CATALOG_SQL for `psql -At` (stdout)
//   node db-catalog-check.ts check  validates psql's output (stdin)
//
// Exit codes: 0 safe; 1 violations (one `catalog-gate: <category>: <subject>` line each, stderr);
// 2 inspection failed (no snapshot: psql error, wrong database) or bad usage.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { CATALOG_SQL, parseSnapshot } from './db-catalog.ts';
import { validateCatalog } from './db-catalog-validator.ts';
import { PRIVILEGE_CONTRACT, SEQUENCE_CONTRACT, SHIPPED } from './db-safety-contract.ts';

export interface GateResult {
  code: 0 | 1 | 2;
  lines: string[];
}

/** The gate's verdict on psql -At output of CATALOG_SQL. */
export function gate(output: string): GateResult {
  const rows = output.split('\n').filter((line) => line.startsWith('{'));
  if (rows.length !== 1) {
    return { code: 2, lines: [`catalog-gate: inspection failed (${rows.length} snapshots)`] };
  }
  let problems: string[];
  try {
    problems = validateCatalog(parseSnapshot(rows[0]), {
      lists: SHIPPED,
      contract: PRIVILEGE_CONTRACT,
      sequences: SEQUENCE_CONTRACT,
    });
  } catch {
    return { code: 2, lines: ['catalog-gate: inspection failed (unreadable snapshot)'] };
  }
  if (problems.length > 0) {
    return { code: 1, lines: problems.map((p) => `catalog-gate: ${p}`) };
  }
  return { code: 0, lines: ['catalog-gate: ok'] };
}

function main(argv: string[]): number {
  if (argv[0] === 'sql' && argv.length === 1) {
    console.log(`${CATALOG_SQL};`);
    return 0;
  }
  if (argv[0] !== 'check' || argv.length !== 1) {
    console.error('usage: db-catalog-check.ts <sql|check>');
    return 2;
  }
  const { code, lines } = gate(readFileSync(0, 'utf8'));
  for (const line of lines) (code === 0 ? console.log : console.error)(line);
  return code;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  process.exitCode = main(process.argv.slice(2));
