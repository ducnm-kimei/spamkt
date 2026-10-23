#!/bin/sh
# S1-01c regression (`make test-migrate-gate`, part of `make test`): the post-migration catalog gate
# is wired into the migrate steps and fails them. On a scratch database (never the dev or test one),
# `make test-db TEST_DB=<scratch>` runs exactly MIGRATE_STEPS, the recipe `make migrate` runs on the
# dev database:
#   1. a fresh, fully migrated database passes;
#   2. a committed violation that role provisioning does not repair (a tenant table without RLS)
#      makes it fail, naming the violation;
#   3. once the violation is removed it passes again.
# The scratch database is dropped on every exit path (trap), so a failed run leaves nothing behind.
set -u
db="${GATE_DB:-spamkt_migrate_gate}"
compose="${COMPOSE:-docker compose}"
out="$(mktemp)"

superuser_psql() { $compose exec -T -u postgres postgres psql -XqAt -v ON_ERROR_STOP=1 "$@"; }
drop_db() { superuser_psql -d postgres -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" >/dev/null 2>&1; }
cleanup() {
  drop_db
  rm -f "$out"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
fail() {
  echo "migrate-gate: FAIL $*" >&2
  tail -n 20 "$out" >&2
  exit 1
}
migrate_scratch() { ${MAKE:-make} --no-print-directory test-db TEST_DB="$db" >"$out" 2>&1; }

drop_db
migrate_scratch || fail "a freshly migrated database did not pass the gate"
grep -q '^catalog-gate: ok' "$out" || fail "the gate did not run on a clean database"

superuser_psql -d "$db" -c 'CREATE TABLE public.s1gate_violation (tenant_id uuid NOT NULL)' \
  || fail "could not create the violation"
if migrate_scratch; then fail "the gate passed with a table without RLS"; fi
grep -q '^catalog-gate: rls-disabled: public.s1gate_violation$' "$out" \
  || fail "the gate failed without naming the violation"

superuser_psql -d "$db" -c 'DROP TABLE public.s1gate_violation' || fail "could not remove the violation"
migrate_scratch || fail "the gate still failed after the violation was removed"
grep -q '^catalog-gate: ok' "$out" || fail "the gate did not run after cleanup"

echo "migrate-gate: ok (clean passes, committed violation fails, cleanup passes again)"
