// drizzle-kit configuration. Run only through the npm scripts of this workspace (cwd = apps/api, so
// the relative paths below do not depend on where the repository is checked out):
//   npm run db:generate -w @spamkt/api   new migration from src/db/schema (no database needed);
//                                        then add FORCE RLS + GRANTs by hand in the SAME .sql file.
//   make migrate                         applies pending migrations as spa_migrator, all pending
//                                        ones in one transaction (Compose `migrate` service).
// Only generate, check and migrate are allowed. push/pull/drop/studio/up/... would edit or
// introspect the database outside reviewed migrations (push would also drop the hand-written
// FORCE RLS and GRANTs it does not know about), so they are refused here.
// Migrator credentials are read only for `migrate`; every other process has spa_app's alone.
//
// Ordering: the migrator skips a migration whose journal `when` is older than the last applied one.
// After merging dev, if dev brought a newer migration than yours (not yet merged), delete yours and
// its snapshot, regenerate it, and re-add the hand-written part (a test checks the journal order).
import { defineConfig } from 'drizzle-kit';
import { loadMigratorDatabaseConfig } from './src/platform/config/database.js';

const ALLOWED = new Set(['generate', 'check', 'migrate']);
// drizzle-kit's subcommand is its first argument (`drizzle-kit <command> [options]`).
const command = process.argv[2]?.startsWith('-') ? undefined : process.argv[2];
if (command !== undefined && !ALLOWED.has(command)) {
  throw new Error(`drizzle-kit ${command} is not allowed here; use db:generate and make migrate`);
}
const db = command === 'migrate' ? loadMigratorDatabaseConfig() : undefined;

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema/index.ts',
  out: './db/migrations',
  strict: true,
  ...(db && { dbCredentials: { ...db, ssl: false } }),
});
