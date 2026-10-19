// drizzle-kit configuration. Run only through the npm scripts of this workspace (cwd = apps/api, so
// the relative paths below do not depend on where the repository is checked out):
//   npm run db:generate -w @spamkt/api   new migration from src/db/schema (no database needed);
//                                        then add RLS + GRANTs by hand in the SAME .sql file.
//   make migrate                         applies pending migrations as spa_migrator, each run in
//                                        one transaction (Compose `migrate` service, see Makefile).
// Migrator credentials are read only when a command needs the database, so `generate` and every
// other process run with spa_app's environment alone.
import { defineConfig } from 'drizzle-kit';
import { loadMigratorDatabaseConfig } from './src/platform/config/database';

const needsDatabase = !process.argv.includes('generate') && !process.argv.includes('check');
const db = needsDatabase ? loadMigratorDatabaseConfig() : undefined;

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema/index.ts',
  out: './db/migrations',
  strict: true,
  ...(db && { dbCredentials: { ...db, ssl: false } }),
});
