#!/bin/sh
# S1-01c regression (`make test-migrate-gate`, part of `make test`): the catalog gate is wired into
# `make migrate` and fails it. On a scratch database (spamkt_migrate_gate*, never the dev or test
# one; MIGRATE_DB points make migrate at it):
#   1. `make test-db TEST_DB=<scratch>` provisions and migrates it (no gate there);
#   2. a committed violation that role provisioning does not repair (a tenant table without RLS)
#      makes the real `make migrate` recipe fail, naming the violation: if that recipe stops running
#      the gate, this step fails;
#   3. once the violation is removed, `make catalog-gate` (the gate steps alone) passes.
# The scratch database is dropped on every exit path (trap); a failed drop is reported.
set -u
db="${GATE_DB:-spamkt_migrate_gate}"
compose="${COMPOSE:-docker compose}"
make="${MAKE:-make}"

# Refuse anything but a scratch name BEFORE touching a database.
case "$db" in
  spamkt_migrate_gate*) ;;
  *) echo "migrate-gate: refusing GATE_DB=$db (only spamkt_migrate_gate*)" >&2; exit 2 ;;
esac
if [ "$db" = "spamkt" ] || [ "$db" = "${TEST_DB:-spamkt_test}" ]; then
  echo "migrate-gate: refusing GATE_DB=$db (the dev or test database)" >&2
  exit 2
fi

out="$(mktemp)"
superuser_psql() { $compose exec -T -u postgres postgres psql -XqAt -v ON_ERROR_STOP=1 "$@"; }
drop_db() { superuser_psql -d postgres -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" >/dev/null; }
cleanup() {
  drop_db || echo "migrate-gate: WARNING could not drop scratch database $db" >&2
  rm -f "$out"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
fail() {
  echo "migrate-gate: FAIL $*" >&2
  tail -n 20 "$out" >&2
  exit 1
}

drop_db || fail "could not drop a leftover scratch database"
$make --no-print-directory test-db TEST_DB="$db" >"$out" 2>&1 || fail "could not migrate the scratch database"

superuser_psql -d "$db" -c 'CREATE TABLE public.s1gate_violation (tenant_id uuid NOT NULL)' \
  || fail "could not create the violation"
if $make --no-print-directory migrate MIGRATE_DB="$db" >"$out" 2>&1; then
  fail "make migrate passed with a tenant table without RLS"
fi
grep -q '^catalog-gate: rls-disabled: public.s1gate_violation$' "$out" \
  || fail "make migrate failed without the gate naming the violation"

superuser_psql -d "$db" -c 'DROP TABLE public.s1gate_violation' || fail "could not remove the violation"
$make --no-print-directory catalog-gate MIGRATE_DB="$db" >"$out" 2>&1 \
  || fail "the gate still failed after the violation was removed"
grep -q '^catalog-gate: ok$' "$out" || fail "the gate did not report ok after cleanup"

echo "migrate-gate: ok (make migrate fails on a committed violation, the gate passes after cleanup)"
