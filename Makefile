# Every command runs inside Docker; the host only needs Docker (OrbStack on macOS).
SHELL := /bin/sh
COMPOSE ?= docker compose
# CPU caps for compose.yaml (owner decision 09/12/2026, docs/plan/workflow/resource-diet.md): tools at most 6 CPUs, web and
# customer-web (`next dev`) at most 3, never above the Docker engine's CPU count (Docker refuses the container then).
# Node 24 reads the cgroup quota (os.availableParallelism), so Vitest sizes its workers to it. 0 = no cap.
ENGINE_CPUS := $(shell docker info --format '{{.NCPU}}' 2>/dev/null | head -n1)
cpu_cap = $(shell n='$(ENGINE_CPUS)'; [ "$${n:-0}" -gt 0 ] 2>/dev/null && { [ "$$n" -lt $(1) ] && echo $$n || echo $(1); } || echo 0)
ifeq ($(origin TOOLS_CPUS),undefined)
TOOLS_CPUS := $(call cpu_cap,6)
endif
ifeq ($(origin WEB_CPUS),undefined)
WEB_CPUS := $(call cpu_cap,3)
endif
export TOOLS_CPUS WEB_CPUS
# The tools image is rebuilt (layer-cached) on every run; CI prebuilds it with Buildx and sets TOOLS_BUILD= .
TOOLS_BUILD ?= --build
TOOLS   := $(COMPOSE) run --rm $(TOOLS_BUILD) tools
# The same container without Redis/Postgres, for offline work (make gen).
TOOLS_NODEPS := $(COMPOSE) run --rm --no-deps $(TOOLS_BUILD) tools
# Compose project name (COMPOSE_PROJECT_NAME from the environment or .env, else `spamkt`), computed
# once on first use; compose errors stay visible. Targets that name volumes/images check it first.
# The tests' own database on the Compose Postgres (#96): compose.yaml gives it to tools as DB_NAME.
# The dev stack (and its worker, which relays every pending outbox event) keeps `spamkt`.
TEST_DB ?= spamkt_test
DEV_DB  := spamkt
# Fail loudly at parse time: tests drain and rewrite their database, so TEST_DB is never the dev one.
ifneq ($(words $(TEST_DB)),1)
$(error TEST_DB must be one database name, got '$(TEST_DB)')
endif
ifeq ($(shell printf '%s' '$(TEST_DB)' | tr A-Z a-z),$(DEV_DB))
$(error TEST_DB must not be the dev database '$(DEV_DB)')
endif
export TEST_DB
PROJECT = $(eval PROJECT := $$(shell $(COMPOSE) config | sed -n 's/^name: //p'))$(PROJECT)
NEED_PROJECT = @test -n "$(PROJECT)" || { echo "make: cannot determine the Compose project name (docker compose config failed)" >&2; exit 1; }
# Heavy suites wait for the machine-wide heavy lock shared with workshopman-crm (scripts/cook-heavy.sh, owner
# decision 11/11/2026): one heavy test suite at a time on the server. Re-entrant (COOK_HEAVY_HELD), so a caller
# that already holds it (the sprint tier of local CI) runs at once. Phase tests (make test-paths) and the PR/task tiers do not take it (16/11/2026). Label: COOK_HEAVY_LABEL, else the Compose project.
HEAVY = bash scripts/cook-heavy.sh "$(or $(COOK_HEAVY_LABEL),$(PROJECT),make):$@"

.PHONY: help cpuset-free workflow-stable workflow-stable-bg workflow-stable-oc workflow-stable-ocfull wf wfoc wfcoc wfcoc-bg wfcoc-status wfcoc-usage wfcoc-test workflow-stable-fallback cook2-check cook2-status cook2-lanes cook2-board cook2-account cook2-pause cook2-switch up down restart logs ps shell psql test test-suite test-db test-sql test-migrate-gate test-paths test-red sprint-gate sprint-clean preview preview-admin preview-seed preview-down preview-clean lint fmt gen gen-check migrate catalog-gate audit-partitions audit-partitions-check channel-health-reconcile outbox-replay seed web-check web-test hooks-test web-build build-images ui-shots smoke-zalo e2e-zalo e2e-khach zalo-spike zalo-logs zalo-token zalo-reset zalo-replay-dead clean

.PHONY: customer-web-test wfcoc-jev-default cook2-fresh

help: ## List available targets
	@grep -E '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN{FS=":.*?## "}{printf "  %-14s %s\n",$$1,$$2}'

up: ## Start the dev stack and wait until healthy (http://spa.localhost)
	$(COMPOSE) up -d --build --wait --renew-anon-volumes

down: ## Stop the dev stack (keeps volumes)
	$(COMPOSE) down

restart: ## Restart the dev stack containers
	$(COMPOSE) restart

logs: ## Follow logs (make logs s=api)
	$(COMPOSE) logs -f $(s)

ps: ## Show service status
	$(COMPOSE) ps

shell: test-db ## Shell in the Node toolchain container (on the test DB TEST_DB, created if needed)
	$(TOOLS) bash

psql: ## psql as spa_app (RLS applies; no superuser fallback)
	@$(COMPOSE) exec -T postgres psql -U spa_app -d spamkt -Atqc 'select 1' >/dev/null 2>&1 || \
	  { echo "psql: cannot connect as spa_app. Is the stack up (make up)? On a volume created before S0-02, run make migrate once. No fallback to the superuser." >&2; exit 1; }
	$(COMPOSE) exec postgres psql -U spa_app -d spamkt

# psql as spa_migrator inside the Compose migrate service, the only container holding that password
# (PGPASSWORD is set inside the container, never on this command line). Vitest and the API keep
# spa_app's credentials alone. MIGRATOR_PSQL goes inside the single-quoted RUN_MIGRATOR script.
RUN_MIGRATOR = $(COMPOSE) run --rm $(TOOLS_BUILD) migrate sh -c
# The same, on the test database.
RUN_MIGRATOR_TEST = $(COMPOSE) run --rm $(TOOLS_BUILD) -e DB_NAME=$(TEST_DB) migrate sh -c
MIGRATOR_PSQL = PGPASSWORD="$$DB_MIGRATOR_PASSWORD" psql --no-psqlrc -q -v ON_ERROR_STOP=1 \
	  -h "$$DB_HOST" -p "$$DB_PORT" -U "$$DB_MIGRATOR_USER" -d "$$DB_NAME"
# Owner-side SQL suites (apps/api/test/db/*.test.sql, each rolled back), then the rollback catalog
# fixtures (S1-01): the script writes one transaction per fixture, psql runs it and the same script
# validates psql's output, failing on any missing snapshot. Owner group: spa_migrator in the migrate
# service. Superuser group: psql as postgres inside the postgres container (as test-db does), fed
# from a FILE the migrate service writes, never from a container's stdout (the tools entrypoint may
# print npm output there); the checking container removes it. A recipe variable, not a sub-make, so
# `make test` migrates once.
CATALOG_FIXTURES := node apps/api/test/support/db-catalog-fixtures.ts
SUPERUSER_FIXTURES_SQL := .test-tmp/catalog-fixtures-superuser.sql
RUN_TEST_SQL = $(RUN_MIGRATOR_TEST) 'set -e; for f in apps/api/test/db/*.test.sql; do \
	  echo "test-sql: $$f"; $(MIGRATOR_PSQL) -f "$$f"; done; \
	  $(CATALOG_FIXTURES) sql owner | $(MIGRATOR_PSQL) -At | $(CATALOG_FIXTURES) check owner; \
	  mkdir -p .test-tmp; $(CATALOG_FIXTURES) sql superuser > $(SUPERUSER_FIXTURES_SQL)' && \
	$(COMPOSE) exec -T -u postgres postgres psql -XAtq -v ON_ERROR_STOP=1 -d $(TEST_DB) \
	  < $(SUPERUSER_FIXTURES_SQL) \
	  | $(COMPOSE) run --rm --no-deps -T $(TOOLS_BUILD) tools \
	    sh -c '$(CATALOG_FIXTURES) check superuser; s=$$?; rm -rf .test-tmp; exit $$s'
# Audit partition maintenance (0005) and tenant chat partitions / raw retention (0038):
# audit_logs_maintenance + tenant_partitions_maintenance as spa_migrator; $(1): check_only.
# Non-check runs drop expired raw months (RAW_EVENTS_RETENTION_DAYS, default 30); check-only never drops.
# Invalid retention fails only tenant maintenance; check-only falls back to 30 to preserve runway alerts.
# Exit codes: 0 ok; 2 unreachable; 3 runway below AUDIT_MIN_MONTHS (0..3);
# 4 login failure; 5 schema not migrated (0005 or 0038 missing); 6 other error.
# Check and run audit before checking tenant, so a missing 0038 never blocks audit renewal.
# Run every available function; combined severity is the largest exit code: 6 > 5 > 4 > 3 > 2 > 0.
AUDIT_MIN_MONTHS ?= 2
# Raw events retention in days (30..90, Q-23 (a)); only channel_events_raw.
RAW_EVENTS_RETENTION_DAYS ?= 30
AUDIT_MAINTENANCE = export PGHOST="$$DB_HOST" PGPORT="$$DB_PORT" PGUSER="$$DB_MIGRATOR_USER" PGDATABASE="$$DB_NAME" \
	  PGPASSWORD="$$DB_MIGRATOR_PASSWORD"; a="audit-partitions: ALERT:"; \
	pg_isready -q -t 10 || { echo "$$a database $$PGHOST:$$PGPORT is not reachable (not started here: make up)" >&2; exit 2; }; \
	result=0; \
	for name in audit_logs_maintenance tenant_partitions_maintenance; do \
	  case "$$name" in \
	    audit_logs_maintenance) migration=0005; sig=integer,boolean; args="$(AUDIT_MIN_MONTHS), $(1)";; \
	    *) migration=0038; sig=integer,boolean,integer; raw_days="$(RAW_EVENTS_RETENTION_DAYS)"; \
	      case "$$raw_days" in ""|*[!0-9]*) \
	        if [ "$(1)" = true ]; then raw_days=30; else \
	          echo "partitions: ERROR: RAW_EVENTS_RETENTION_DAYS must be a whole number of days (30..90)" >&2; result=6; continue; \
	        fi;; esac; \
	      if [ "$(1)" = true ]; then case "$$raw_days" in [3-8][0-9]|90) ;; *) raw_days=30;; esac; fi; \
	      args="$(AUDIT_MIN_MONTHS), $(1), $$raw_days";; \
	  esac; \
	  if fn=$$(psql -XqAt -v ON_ERROR_STOP=1 -c "SELECT to_regprocedure('\''public.$$name($$sig)'\'') IS NOT NULL"); then \
	    if [ "$$fn" != t ]; then \
	      echo "partitions: WARNING: schema not migrated: $$name ($$migration) is missing; run make migrate" >&2; mapped=5; \
	    else \
	      out=$$(psql -XqAt -v ON_ERROR_STOP=1 -c "SELECT $$name($$args)" 2>&1) && rc=0 || rc=$$?; \
	      if [ $$rc -eq 0 ]; then echo "$$out"; mapped=0; else \
	        echo "$$out" >&2; mapped=6; \
	        case "$$out" in *"ALERT: "*" runway "*) mapped=3;; *) [ $$rc -ne 2 ] || mapped=2;; esac; \
	      fi; \
	    fi; \
	  else \
	    echo "$$a cannot log in to $$PGDATABASE as $$PGUSER (authentication or permission)" >&2; mapped=4; \
	  fi; \
	  if [ $$mapped -gt $$result ]; then result=$$mapped; fi; \
	done; exit $$result

# The catalog gate (S1-01c): the shared reader, validator and contracts of test/db/rls-safety.test.ts
# against the database just migrated, as spa_migrator in the migrate service (runtime roles are
# checked by name). Any violation, or a failed inspection, fails the recipe.
CATALOG_GATE := node apps/api/test/support/db-catalog-check.ts
CATALOG_GATE_STEPS = set -e; $(CATALOG_GATE) sql | $(MIGRATOR_PSQL) -At | $(CATALOG_GATE) check
# make migrate: migrations, then audit and tenant chat partition maintenance (in a subshell: it always exits), then
# the catalog gate on the same DB_NAME. Not test-db: a contract drift must not block make test or
# make shell, and test/db/rls-safety.test.ts checks the test database anyway.
MIGRATE_STEPS = set -e; npm run db:migrate -w @spamkt/api; ( $(call AUDIT_MAINTENANCE,false) ); \
	  $(CATALOG_GATE_STEPS)
# MIGRATE_DB: test-only override of the database make migrate / make catalog-gate work on, for the
# scratch database of test-migrate-gate only (any other name is refused). Unset: compose's DB_NAME.
ifneq ($(filter-out spamkt_migrate_gate%,$(MIGRATE_DB)),)
$(error MIGRATE_DB may only name a spamkt_migrate_gate* scratch database)
endif
RUN_MIGRATE = $(COMPOSE) run --rm $(TOOLS_BUILD) $(if $(MIGRATE_DB),-e DB_NAME=$(MIGRATE_DB)) migrate sh -c

test: ## Migrate the test DB, then all tests: Vitest over test/, apps/, packages/ (never docs/research), then the log scan, then test-sql and test-migrate-gate (under the heavy lock)
	@$(HEAVY) $(MAKE) --no-print-directory test-suite

# The body of make test, run under the heavy lock; call make test, not this.
# S3-20g: every @spamkt/api logger is teed to TEST_LOG_DIR (apps/api/test/setup/log-tee.ts), then
# log-scan.mjs fails on a full phone or skin/health data in those lines (exit 2: nothing was teed).
test-suite: test-db
	$(TOOLS) sh -c 'rm -rf .test-tmp/test-logs && TEST_LOG_DIR=/repo/.test-tmp/test-logs npm test && node apps/api/test/support/log-scan.mjs .test-tmp/test-logs'
	$(RUN_TEST_SQL)
	$(MAKE) --no-print-directory test-migrate-gate

sprint-gate: ## Heavy level: make sprint-gate S=S3 [MODE=parallel|normal] (whole make test, build-images, E2E smoke on origin/dev). parallel (the automated flow's default) pauses this repo's other cook2 runners, runs the tests as two lanes on their own CPU sets (scripts/cpuset-guard.sh, pinned during the gate only), then resumes the runners
	@test -n "$(S)" || { echo "usage: make sprint-gate S=S3 [MODE=parallel|normal]"; exit 2; }
	bash scripts/workflow-stable/sprint-gate-run.sh $(S) $(or $(MODE),parallel)

sprint-clean: ## End-of-sprint Docker cleanup of the sprint's lane stacks (the green sprint gate runs it): make sprint-clean S=S10 [ARGS=--dry-run]
	@test -n "$(S)" || { echo "usage: make sprint-clean S=S10 [ARGS=--dry-run]"; exit 2; }
	@bash scripts/workflow-stable/sprint-clean.sh $(S) $(ARGS)

# Phase check (cook2 verify.sh): only the given test paths, no test-sql, no test-migrate-gate. The whole
# suite (make test) runs once per task at the task gate. Usage: make test-paths P="apps/api/test/push/ apps/api/test/rbac/"
test-paths: test-db ## Vitest on the given paths only (P="..."); the phase check, not the task gate
	@test -n "$(P)" || { echo "test-paths: P is empty"; exit 2; }
	$(TOOLS) npx vitest run $(P)

# Jev RED checkpoint (issue #1931): the controller's own run of the declared tests, JSON report only. P is the validated
# test file list, RED_REPORT the run's report path under .test-tmp/red/ (a leftover report is removed before the run).
# Docker only, in this project's tools container; no arbitrary command is reachable from here.
test-red: test-db ## Vitest JSON report of the given test files only (P="..." RED_REPORT=.test-tmp/red/<run>.json): the Jev RED checkpoint, not a gate
	@test -n "$(P)" || { echo "test-red: P is empty"; exit 2; }
	@case "$(RED_REPORT)" in .test-tmp/red/*.json) ;; *) echo "test-red: RED_REPORT must be .test-tmp/red/<run>.json"; exit 2 ;; esac
	@case "$(RED_REPORT)" in *..*|*' '*) echo "test-red: unsafe RED_REPORT"; exit 2 ;; esac
	$(TOOLS) npx vitest run --reporter=json --outputFile=$(RED_REPORT) $(P)

# Gate wiring regression (S1-01c): on a scratch database, a committed violation makes make migrate
# fail and its removal makes the gate pass again; the scratch database is always dropped.
test-migrate-gate: ## Scratch DB: make migrate fails on a committed catalog violation, the gate passes after cleanup (part of make test)
	MAKE="$(MAKE)" COMPOSE="$(COMPOSE)" TEST_DB="$(TEST_DB)" sh apps/api/test/db/migrate-gate.test.sh

test-sql: test-db ## Rolled-back SQL suites and catalog fixtures as spa_migrator, then fixtures as the postgres superuser (part of make test)
	$(RUN_TEST_SQL)

# S2-19 measurements for the PR (not part of make test): the chat permission and realtime recipient
# matrices, the two no-loss soaks (1 000 messages each, one command per soak: one SOAK_OUT each) and
# the realtime latency, each writing its ledger under S2_OUT (counts, codes, timings only), then
# s2-report.mjs prints them as markdown tables (no ids).
.PHONY: test-s2-report test-s2-report-run test-redis-restart test-redis-restart-run
S2_OUT := .test-tmp/s2-19
S2_VITEST := npx vitest run --config vitest.config.ts --project @spamkt/api:serial
test-s2-report: ## S2-19 matrices, soaks and latency with their ledgers, then a markdown summary of the numbers (heavy lock)
	@$(HEAVY) $(MAKE) --no-print-directory test-s2-report-run
test-s2-report-run: test-db
	mkdir -p $(S2_OUT)
	rm -f $(S2_OUT)/chat-matrix.json $(S2_OUT)/realtime-matrix.json $(S2_OUT)/ingest-soak.json \
	  $(S2_OUT)/gateway-soak.json $(S2_OUT)/latency.json
	$(TOOLS) env CHAT_MATRIX_OUT=$(S2_OUT)/chat-matrix.json REALTIME_MATRIX_OUT=$(S2_OUT)/realtime-matrix.json \
	  npx vitest run --config vitest.config.ts --project @spamkt/api \
	  apps/api/test/rbac/chat-permission-matrix.test.ts apps/api/test/realtime/realtime-recipient-matrix.test.ts
	$(TOOLS) env SOAK_MESSAGES=1000 SOAK_OUT=$(S2_OUT)/ingest-soak.json \
	  $(S2_VITEST) apps/api/test/soak/ingest-no-loss.serial.test.ts
	$(TOOLS) env SOAK_MESSAGES=1000 SOAK_OUT=$(S2_OUT)/gateway-soak.json \
	  $(S2_VITEST) apps/api/test/soak/gateway-no-loss.serial.test.ts
	$(TOOLS) env LATENCY_OUT=$(S2_OUT)/latency.json $(S2_VITEST) apps/api/test/soak/realtime-latency.serial.test.ts
	$(TOOLS_NODEPS) node apps/api/test/soak/s2-report.mjs $(S2_OUT)

# S3-20f measurements for the PR (not part of make test): the chat and customer permission matrices,
# the realtime and push recipient matrices, the push p95, the push storm and the auto-assign race
# over HTTP, each writing its ledger under S3_OUT (route/event/kind names, counts, codes, timings
# only), then s3-report.mjs prints them as markdown tables (no ids).
.PHONY: test-s3-report test-s3-report-run
S3_OUT := .test-tmp/s3-20
test-s3-report: ## S3-20 matrices, push storm, auto-assign race and push p95 with their ledgers, then a markdown summary (heavy lock)
	@$(HEAVY) $(MAKE) --no-print-directory test-s3-report-run
test-s3-report-run: test-db
	mkdir -p $(S3_OUT)
	rm -f $(S3_OUT)/chat-matrix.json $(S3_OUT)/customer-matrix.json $(S3_OUT)/realtime-matrix.json \
	  $(S3_OUT)/push-matrix.json $(S3_OUT)/push-p95.json $(S3_OUT)/push-storm.json \
	  $(S3_OUT)/auto-assign-race.json
	$(TOOLS) env CHAT_MATRIX_OUT=$(S3_OUT)/chat-matrix.json CUSTOMER_MATRIX_OUT=$(S3_OUT)/customer-matrix.json \
	  REALTIME_MATRIX_OUT=$(S3_OUT)/realtime-matrix.json PUSH_MATRIX_OUT=$(S3_OUT)/push-matrix.json \
	  npx vitest run --config vitest.config.ts --project @spamkt/api \
	  apps/api/test/rbac/chat-permission-matrix.test.ts apps/api/test/rbac/customer-permission-matrix.test.ts \
	  apps/api/test/realtime/realtime-recipient-matrix.test.ts apps/api/test/push/push-recipient-matrix.test.ts
	$(TOOLS) env PUSH_P95_OUT=$(S3_OUT)/push-p95.json PUSH_STORM_OUT=$(S3_OUT)/push-storm.json \
	  AUTO_ASSIGN_RACE_OUT=$(S3_OUT)/auto-assign-race.json \
	  $(S2_VITEST) apps/api/test/push/push-pipeline.serial.test.ts apps/api/test/push/push-storm.serial.test.ts \
	  apps/api/test/chat/auto-assign-http.serial.test.ts
	$(TOOLS_NODEPS) node apps/api/test/soak/s3-report.mjs $(S3_OUT)

# A REAL Redis restart in the middle of the core soak (S2-19 brainstorm D6), run from the host: the
# tools container cannot restart a Compose service. Only the `redis` service of THIS Compose project
# is restarted; the owner's stack (project `spamkt`, the default when COMPOSE_PROJECT_NAME is unset)
# is refused. Writes $(S2_OUT)/ingest-soak-restart.json.
test-redis-restart: ## Core no-loss soak with a real restart of this project's Redis mid-stream (refused on project spamkt; heavy lock)
	@$(HEAVY) $(MAKE) --no-print-directory test-redis-restart-run
test-redis-restart-run:
	$(NEED_PROJECT)
	@case "$(PROJECT)" in ""|spamkt) echo "test-redis-restart: refusing Compose project '$(PROJECT)' (set COMPOSE_PROJECT_NAME to a worktree's own project)" >&2; exit 2;; esac
	$(MAKE) --no-print-directory test-db
	COMPOSE="$(COMPOSE)" sh apps/api/test/soak/redis-restart.sh

# The test database (TEST_DB) next to the dev one, provisioned exactly like it: created once by the
# superuser inside the postgres container, then the same role script (database-level grants apply to
# the database it connects to), migrations and audit partitions. Never touches the dev database.
# app.environment = 'test' replaces the dev server's 'development' marker here, so the dev seed
# refuses the test database (S0-09c).
test-db: ## Create (once) and migrate the test database TEST_DB (part of make test)
	$(COMPOSE) up -d --wait postgres
	$(COMPOSE) exec -T -u postgres postgres sh -c \
	  'psql -XAt -d postgres -c "SELECT datname FROM pg_database" | grep -qx "$(TEST_DB)" || createdb "$(TEST_DB)"'
	$(COMPOSE) exec -T -u postgres -e POSTGRES_DB=$(TEST_DB) postgres sh /docker-entrypoint-initdb.d/010-roles.sh
	$(COMPOSE) exec -T -u postgres postgres psql -Xq -v ON_ERROR_STOP=1 -d postgres \
	  -c "ALTER DATABASE \"$(TEST_DB)\" SET app.environment = 'test'"
	$(RUN_MIGRATOR_TEST) 'set -e; npm run db:migrate -w @spamkt/api; $(call AUDIT_MAINTENANCE,false)'

lint: hooks-test ## ESLint + Prettier check (workspace typecheck joins with the first workspace), after the hook tests
	$(TOOLS) npm run lint

hooks-test: ## Tests of the guard hook (.claude/hooks/guard.py), pr_risk.py, the workflow-stable helpers (model policy, sprint-report) and phase.test.sh, host python3, no Docker
	python3 -m unittest discover -s .claude/hooks/test -p 'test_*.py'
	python3 -m unittest discover -s .github/scripts/test -p 'test_*.py'
	python3 -m unittest discover -s scripts/workflow-stable -p 'test_*.py'
	python3 -m unittest discover -s scripts/wfcoc -p 'test_[!j]*.py'
	@# Jev's suite (~18 min) is not part of hooks-test (owner decision 15/12/2026: no task runs Jev tests);
	@# run `make wfcoc-jev-test` explicitly when it is needed.
	bash scripts/workflow-stable/phase.test.sh
	bash scripts/workflow-stable/oc-backend.test.sh
	bash scripts/workflow-stable/leader-tick.test.sh
	bash scripts/workflow-stable/net-retry.test.sh
	bash scripts/workflow-stable/task-gate-premerge.test.sh
	bash scripts/wfcoc/jev-config-carry.test.sh
	bash scripts/cook2-account.test.sh
	bash scripts/workflow-stable/opencode.test.sh
	bash scripts/wfcoc/test_dispatch.sh
	bash scripts/wfcoc/test_phase_wfcoc.sh
	bash scripts/cpuset-guard.test.sh
	bash scripts/cook-medium.test.sh
	bash scripts/cook2-result.test.sh

fmt: ## Prettier on maintained code and config
	$(TOOLS) npm run fmt

# Generated API files: the OpenAPI spec, then the web and customer web clients generated from the
# spec the api step has just written (never from an older one). Customer web includes only /portal paths.
GENERATED_API := apps/api/openapi.json apps/web/lib/api/schema.d.ts apps/customer-web/lib/api/schema.d.ts
# Every workspace gen script, one at a time. npm orders workspaces by the package.json patterns
# (packages/*, apps/*), then by path within a pattern, so apps/api runs before both web clients. A failing
# step does not stop npm from running the later ones, but npm then exits non-zero and make fails.
GEN_CMD := npm run gen --workspaces --if-present

# --no-deps: generation needs no Redis, database or running API; the spec is built offline from the
# Nest application.
gen: ## Every workspace gen script: OpenAPI spec (apps/api), then web + customer web TS clients (customer: only /portal)
	$(TOOLS_NODEPS) sh -ec '$(GEN_CMD)'

# CI drift gate, in the same tools container as gen (the image has git; /repo is a safe.directory).
# Run it from the main checkout: in a git worktree, .git points outside the bind-mounted repository.
gen-check: ## make gen, then fail on any changed committed file or new untracked file it leaves
	$(TOOLS_NODEPS) sh -ec '$(GEN_CMD); scripts/check-generated-api.sh $(GENERATED_API)'

# 1. Role provisioning runs as the postgres superuser inside the postgres container (never from an
#    app service), so it also covers volumes created before S0-02, whose init scripts never re-run.
# 2. Pending migrations (apps/api/db/migrations) are applied by drizzle-kit as spa_migrator, in the
#    Compose `migrate` service: the only container that receives spa_migrator's password (from
#    compose.yaml, never on this command line). Both steps are idempotent; either failing stops make.
# 3. Then audit-partitions (shared macro): audit_logs_maintenance (0005) and
#    tenant_partitions_maintenance (0038) ensure audit and tenant chat partitions for the current
#    UTC month + 3 (also the previous month), drop expired raw months (RAW_EVENTS_RETENTION_DAYS,
#    default 30), and check every runway; missing 0038 exits 5; largest error code wins.
# 4. Then the catalog gate (MIGRATE_STEPS): a database that breaks the RLS / privilege contracts
#    fails make migrate, whichever migration or manual change caused it.
migrate: ## Provision DB roles, apply pending migrations as spa_migrator, audit-partitions, then catalog-gate (idempotent)
	$(COMPOSE) up -d --wait postgres
	$(COMPOSE) exec -T -u postgres postgres sh /docker-entrypoint-initdb.d/010-roles.sh
	$(RUN_MIGRATE) '$(MIGRATE_STEPS)'

catalog-gate: ## The catalog gate alone on the running dev DB (make migrate runs it): exit 1 on violations, 2 if unreadable
	$(RUN_MIGRATE) '$(CATALOG_GATE_STEPS)'

# The maintenance targets never start or recreate postgres (--no-deps, no `up`): they run against the
# database that is already up and fail with exit 2 and an ALERT line when it is not reachable.
audit-partitions: ## Ensure audit and tenant chat partitions, drop expired raw months (RAW_EVENTS_RETENTION_DAYS, default 30); missing 0038 exits 5; audit runs first, largest error code wins
	$(COMPOSE) run --rm --no-deps $(TOOLS_BUILD) migrate sh -c '$(call AUDIT_MAINTENANCE,false)'

audit-partitions-check: ## Check audit and tenant chat runway (AUDIT_MIN_MONTHS, default 2) and overdue raw retention, never drop; missing 0038 exits 5; audit runs first, largest error code wins
	$(COMPOSE) run --rm --no-deps $(TOOLS_BUILD) migrate sh -c '$(call AUDIT_MAINTENANCE,true)'

channel-health-reconcile: ## Rebuild platform_channel_health from channel_accounts as spa_migrator (S2-18, Q-25 (b)); prints the number of active accounts synced
	$(COMPOSE) run --rm --no-deps $(TOOLS_BUILD) migrate sh -c 'export PGHOST="$$DB_HOST" PGPORT="$$DB_PORT" PGUSER="$$DB_MIGRATOR_USER" PGDATABASE="$$DB_NAME" PGPASSWORD="$$DB_MIGRATOR_PASSWORD"; psql -XqAt -v ON_ERROR_STOP=1 -c "SELECT public.channel_health_reconcile()"'

# Dead-lettered outbox events (Redis Stream spamkt:outbox:dead; alert on XLEN > 0), after the fix.
# In the worker container: the dev database and Redis DB 0 (tools use the test ones), worker config.
outbox-replay: ## Re-dispatch dead-lettered outbox events as spa_relay (IDS="[--forget] <event uuid> ..."; rows of the last day)
	$(COMPOSE) run --rm --build worker npm run -s outbox:replay -- $(IDS)

# Super Admin accounts (S1-15h): the `platform-admin` service (logging driver `none`: the enrolment
# URI never reaches dockerd's logs), removed after the run; -T when stdin is piped (reset-password).
platform-admin: ## Create / reset a Super Admin (ARGS="create --email E --name 'N'" | "reset-password --email E" | "reset-totp --email E")
	$(COMPOSE) --profile cli run --rm $(TOOLS_BUILD) $(if $(shell [ -t 0 ] && echo tty),,-T) platform-admin $(ARGS)

# DEV ONLY (S0-09c): Spa Demo + 2 branches + demo.spa.localhost on the dev database, rerun-safe.
# Refused here unless SEED_ALLOW=dev is given on the invocation. Run make migrate first. A NEW demo
# tenant is provisioned atomically (S1-16g) and needs a Super Admin: run `make platform-admin
# ARGS="create --email E --name N"` once before (no admin => SEED_ADMIN_MISSING). Two steps:
#   1. the `seed` service as spa_app (refuses unless NODE_ENV=development, DB_NAME=spamkt and the
#      database carries the dev compose's app.environment = 'development'): tenant, branches, keys;
#   2. the `migrate` service (the only holder of spa_migrator's password) runs the fixed
#      apps/api/db/dev/seed-domains.sql (same database and marker checks): the tenant_domains row.
seed: ## DEV ONLY: SEED_ALLOW=dev make seed -> demo tenant at http://demo.spa.localhost (needs `make platform-admin` first)
	@test "$(SEED_ALLOW)" = dev || { echo "make seed: DEV ONLY; run SEED_ALLOW=dev make seed" >&2; exit 2; }
	$(COMPOSE) run --rm $(TOOLS_BUILD) -e SEED_ALLOW=dev seed
	$(RUN_MIGRATOR) '$(MIGRATOR_PSQL) -f apps/api/db/dev/seed-domains.sql'

# `make preview` (owner decision 09/12/2026, resource-diet.md): ONE fixed stack, project spa-preview, for the owner to look
# at this checkout by hand on the BUILT images (compose.e2e-runtime.yaml: `next build` inside the image build, then
# `next start`; no `next dev`, no source mounts). http://<tenant>.spa.localhost:$(PREVIEW_PORT). Database, Redis and object
# storage get other host ports (database and Redis random), so it runs beside the dev stack. Demo data once: make preview-admin ARGS="create
# --email ... --name ..." then make preview-seed (as make platform-admin / make seed, README). Volumes survive
# preview-down; preview-clean removes them.
# Object storage keeps a fixed port: presigned URLs (images, media, uploads) point the browser at it.
PREVIEW_PORT ?= 8088
PREVIEW_S3_PORT ?= 58088
PREVIEW_ENV = COMPOSE_PROJECT_NAME=spa-preview COMPOSE_FILE=compose.yaml:compose.e2e-runtime.yaml HTTP_HOST_PORT=$(PREVIEW_PORT) \
	S3_HOST_PORT=$(PREVIEW_S3_PORT) POSTGRES_HOST_PORT=0 REDIS_HOST_PORT=0 ZALO_HOST_PORT=0

preview: ## Build the runtime images of this checkout and start the fixed preview stack (http://demo.spa.localhost:$(PREVIEW_PORT)), then migrate
	$(PREVIEW_ENV) $(COMPOSE) up -d --build --wait
	$(PREVIEW_ENV) $(MAKE) --no-print-directory migrate
	@echo "preview: http://demo.spa.localhost:$(PREVIEW_PORT)  (demo data: make preview-admin ARGS=..., make preview-seed; stop: make preview-down)"

preview-admin: ## Super Admin on the preview stack (as make platform-admin): make preview-admin ARGS="create --email ... --name ..."
	$(PREVIEW_ENV) $(MAKE) --no-print-directory platform-admin

preview-seed: ## DEV demo data on the preview stack (as SEED_ALLOW=dev make seed)
	$(PREVIEW_ENV) $(MAKE) --no-print-directory seed SEED_ALLOW=dev

preview-down: ## Stop the preview stack, keep its volumes and images
	$(PREVIEW_ENV) $(COMPOSE) down --remove-orphans

preview-clean: ## Remove the preview stack with its volumes and images
	$(PREVIEW_ENV) $(COMPOSE) down -v --rmi local --remove-orphans
	docker image rm -f spa-preview-api:runtime spa-preview-web:runtime spa-preview-customer-web:runtime 2>/dev/null || true

ui-shots: ## Capture product/demo comparisons locally (ARGS="--routes login"); requires up, migrate and seed
	$(NEED_PROJECT)
	@case "$(PROJECT)" in ""|spamkt) echo "ui-shots: refusing Compose project '$(PROJECT)'; set COMPOSE_PROJECT_NAME to a worktree project" >&2; exit 2;; esac
	@for service in caddy web customer-web api postgres; do \
	  test -n "$$( $(COMPOSE) ps --status running -q $$service )" || \
	    { echo "ui-shots: run make up, make migrate, then SEED_ALLOW=dev make seed (see README first-time activation)" >&2; exit 2; }; \
	done
	@mkdir -p .ui-shots
	$(COMPOSE) run --rm --no-deps --build ui-shots $(ARGS)

web-check: ## Web + customer web: no raw colours, tokens up to date
	$(TOOLS) sh -ec 'npm run check:tokens -w apps/web; npm run check:tokens -w apps/customer-web'
web-test: ## Web workspace tests only (Vitest project @spamkt/web), no database: used by local CI in web-only mode
	$(TOOLS_NODEPS) npm test -w apps/web
customer-web-test: ## Customer web workspace tests only (Vitest project @spamkt/customer-web), no database
	$(TOOLS_NODEPS) npm test -w apps/customer-web
web-build: ## Web + customer web: production Next builds in the tools container (same as CI)
	$(COMPOSE) run --rm $(TOOLS_BUILD) -e NEXT_TELEMETRY_DISABLED=1 tools sh -ec 'npm run build -w apps/web; npm run build -w apps/customer-web'

build-images: ## Build the production (runtime) images of api, web, customer-web and zalo-gateway
	$(NEED_PROJECT)
	@for app in api web customer-web zalo-gateway; do \
	  docker build -f deploy/docker/$$app.Dockerfile --target runtime -t $(PROJECT)-$$app:runtime . || exit 1; \
	done

# Full-stack Zalo smoke (S2-21d), DEV ONLY, never real Zalo (invariant 10): the stack on the built runtime
# images (compose.e2e-runtime.yaml; SMOKE_STACK=dev for the dev images) + the
# gateway in DB mode with the file-driven fake SDK, then a fresh tenant through the real HTTP API
# (connect -> QR -> connected -> inbound -> reply -> sent). Refused on project `spamkt`; exit codes in
# scripts/smoke-zalo.sh. Removes the fake-mode gateway afterwards; leaves the stack up (make down).
smoke-zalo: ## Full-stack Zalo smoke with the fake zca SDK on this project's stack (connect, QR, inbound, reply; never real Zalo)
	COMPOSE="$(COMPOSE)" MAKE="$(MAKE)" TOOLS_BUILD="$(TOOLS_BUILD)" sh scripts/smoke-zalo.sh

# DEV/TEST ONLY (S2-22a, S3-20h): the same stack and fake-SDK gateway as smoke-zalo, the dev worker
# replaced for the run by a test-only worker whose push transport records to a file (restored
# afterwards), then the Playwright specs (scripts/e2e-zalo/) drive the UI: S2 (connect -> reply) and
# S3 (queue + one push -> reply -> auto-assign -> transfer -> @mention -> clinical tab refused), plus
# the S4 setup/handoff guard (S4-16f; booking-flow steps arrive in S4-16g).
# Exit codes as smoke-zalo: 10-17 the failing S2 step, 20-28 the failing S3 step,
# 30-39 the S4 setup and booking-flow steps, 40-46 the S5 setup and work-schedule grid steps (S5-13d,
# no Zalo account connected), S5b codes 50-59 (leave, shifts and booking link), 4 gateway/worker.
e2e-zalo: ## Browser e2e with the fake zca SDK and a recording push transport (S2 connect/reply, S3 queue/push/assign/mention; never real Zalo)
	COMPOSE="$(COMPOSE)" MAKE="$(MAKE)" TOOLS_BUILD="$(TOOLS_BUILD)" sh scripts/smoke-zalo.sh --e2e

# S10-26a: the PUBLIC customer app (/khach/) in a browser, no login: published branch and service, deep
# links, tenant B sees nothing of A, spaId / tenantId from the client never switch tenant. Two fresh
# tenants through the real API (scripts/e2e-khach.sh; refuses the project `spamkt`). Exit codes: 2 refused,
# 3 stack or migrations, 10 driver setup, 11 browser spec.
e2e-khach: ## Browser e2e of the public customer app (/khach/): deep links, tenant isolation, spoofed spaId (S10-26a)
	COMPOSE="$(COMPOSE)" MAKE="$(MAKE)" TOOLS_BUILD="$(TOOLS_BUILD)" sh scripts/e2e-khach.sh

# DEV ONLY, TEST Zalo accounts only (CLAUDE.md invariant 10): the gateway under the Compose profile
# `zalo`, never started by `make up` or `make test`. Accounts come from ZALO_ACCOUNTS in .env.
zalo-spike: ## Start the Zalo gateway + dev QR page on 127.0.0.1:ZALO_HOST_PORT (TEST account only, S0-10)
	$(COMPOSE) --profile zalo up -d --build --wait zalo-gateway
	@echo "zalo-spike: dev page http://$$($(COMPOSE) --profile zalo port zalo-gateway 58080); access code: make zalo-token"

zalo-logs: ## Follow the Zalo gateway logs
	$(COMPOSE) --profile zalo logs -f zalo-gateway

# A new token at every gateway start, kept in the zalodata volume (0600) and never logged; printed
# only here, on request, to this terminal: paste it once into the dev page.
zalo-token: ## Print the dev page's access code (/data/dev-http-token of the running gateway)
	@$(COMPOSE) --profile zalo exec -T zalo-gateway cat /data/dev-http-token || \
	  { echo "zalo-token: gateway not running or dev page off (make zalo-spike, ZALO_DEV_HTTP=true)" >&2; exit 1; }

# Only this project's gateway state, the zalodata volume: sealed sessions, send quota, the dev page's
# token and send keys. PostgreSQL, Redis (per-account zalo:events:<id> streams) and every other
# volume are left alone.
zalo-reset: ## Stop the gateway and DELETE its saved Zalo sessions, quota and dev page state
	$(NEED_PROJECT)
	$(COMPOSE) --profile zalo rm -sf zalo-gateway
	docker volume rm -f $(PROJECT)_zalodata

# Dev runs source; production: node dist/tools/replay-dead.js in the runtime image; gateway may keep running (atomic per entry).
zalo-replay-dead: ## Re-drive one account's dead-lettered Zalo raw entries, idempotent (ARGS="--account <uuid> [--id <dead id>]... [--code <code>]... [--dry-run]"; TEST account only)
	$(COMPOSE) --profile zalo run --rm --build zalo-gateway node --conditions=@spamkt/source --import @swc-node/register/esm-register src/tools/replay-dead.ts $(ARGS)

# workflow-stable (.claude/skills/workflow-stable/SKILL.md, docs/plan/workflow/workflow-stable.md): Claude plays every role, in its own worktree
# ../spamkt-cook2-<t> with its own Compose project. COOK2_AWAKE keeps the machine awake (the screen may sleep):
# caffeinate -ims (macOS); systemd-inhibit idle:sleep, or idle only when polkit denies sleep to a non-seat session (Linux).
COOK2_AWAKE = if command -v caffeinate >/dev/null 2>&1; then set -- caffeinate -ims; \
	elif command -v systemd-inhibit >/dev/null 2>&1 && systemd-inhibit --what=idle:sleep true 2>/dev/null; then \
	  set -- systemd-inhibit --what=idle:sleep --why="cook2 $(T)"; \
	elif command -v systemd-inhibit >/dev/null 2>&1 && systemd-inhibit --what=idle true 2>/dev/null; then \
	  set -- systemd-inhibit --what=idle --why="cook2 $(T)"; \
	else set --; fi
# Owner entry points stop when this checkout's workflow scripts are older than origin/dev (COOK2_ALLOW_STALE=1 to run them).
cook2-fresh:
	@bash scripts/cook2-launch.sh check-fresh

# Built in the shell: make's word functions (abspath, notdir) split a path with spaces ("World War").
COOK2_WT = $(shell bash -c '. scripts/cook2-lib.sh; cook2_control_wt "$$1"' _ '$(T)')
workflow-stable: cook2-fresh ## Run /workflow-stable (the only flow): a sprint (T=S6) or ONE task (T=S6-11); MERGE=owner to never auto-merge; background session cook2-<T>
	@test -n "$(T)" || (echo "usage: make workflow-stable T=S6|S6-11 [MERGE=owner]" && exit 1)
	@scripts/cook2-runner.sh --check $(T)
	@$(COOK2_AWAKE); exec "$$@" scripts/cook2-runner.sh $(T) $(or $(MERGE),auto)

workflow-stable-bg: cook2-fresh ## make workflow-stable detached from this terminal or tool session, output in .cook2/make-cook2-<T>.out
	@test -n "$(T)" || (echo "usage: make workflow-stable-bg T=S6 [MERGE=owner]" && exit 1)
	@scripts/cook2-runner.sh --check $(T) >/dev/null
	@$(COOK2_AWAKE); d=$$(bash scripts/cook2-launch.sh shared) && mkdir -p "$$d" || exit 1; \
	nohup perl -MPOSIX -e 'setsid; exec @ARGV or die "exec $$ARGV[0]: $$!\n"' "$$@" scripts/cook2-runner.sh $(T) $(or $(MERGE),auto) > "$$d/make-cook2-$(T).out" 2>&1 < /dev/null &
	@echo "workflow-stable $(T) started; make cook2-status T=$(T), stop with make cook2-stop T=$(T)"

workflow-stable-oc: cook2-fresh ## workflow-stable-bg with OpenCode as the code writer (models by role, models.json "opencode": DeepSeek Flash for sonnet-tier phases, GLM 5.3 for opus-tier): Claude brainstorms, plans, verifies, reviews; T=S6 or S6-11, MERGE=owner, OC_MODEL=<model> + OC_PROVIDER=<provider> to pin one model (owner only)
	@test -n "$(T)" || (echo "usage: make workflow-stable-oc T=S6|S6-11 [MERGE=owner] [OC_MODEL=<model> [OC_PROVIDER=opencode-go]]" && exit 1)
	@COOK2_IMPLEMENTER=opencode $(if $(OC_MODEL),COOK2_OC_MODEL="$(OC_MODEL)" COOK2_OC_PROVIDER="$(or $(OC_PROVIDER),opencode-go)") $(MAKE) --no-print-directory workflow-stable-bg T=$(T) $(if $(MERGE),MERGE=$(MERGE))

wf: cook2-fresh ## Short for the full-Claude flow in the background: make wf T=S6|S6-11 [MERGE=owner] [TASK_PR=0]. One task = one PR (ref/task-pr.md; TASK_PR=0 back to one PR per phase). Forces Claude as orchestrator and code writer (a target that ran OpenCode before switches back)
	@test -n "$(T)" || (echo "usage: make wf T=S6|S6-11 [MERGE=owner]" && exit 1)
	@COOK2_ORCH=claude COOK2_IMPLEMENTER=claude COOK2_TASK_PR=$(or $(TASK_PR),1) $(MAKE) --no-print-directory workflow-stable-bg T=$(T) $(if $(MERGE),MERGE=$(MERGE))

wfoc: cook2-fresh ## Short for Claude + OpenCode in the background (make workflow-stable-oc): OpenCode writes the code, Claude brainstorms, plans, verifies, reviews. make wfoc T=S6|S6-11 [MERGE=owner] [OC_MODEL=..]
	@test -n "$(T)" || (echo "usage: make wfoc T=S6|S6-11 [MERGE=owner] [OC_MODEL=<model> [OC_PROVIDER=opencode-go]]" && exit 1)
	@COOK2_ORCH=claude $(MAKE) --no-print-directory workflow-stable-oc T=$(T) $(if $(MERGE),MERGE=$(MERGE)) $(if $(OC_MODEL),OC_MODEL="$(OC_MODEL)") $(if $(OC_PROVIDER),OC_PROVIDER="$(OC_PROVIDER)")

# wfcoc (scripts/wfcoc/, docs/plan/workflow/wfcoc.md): a cheap DeepSeek-Flash OpenCode coordinator dispatches every role
# through scripts/wfcoc/router.py (deterministic model policy + cross-provider fallback). The target records
# .cook2/<target>/flow=wfcoc; WFC_FLOW=0 returns that target to workflow-stable.
wfcoc: cook2-fresh ## Run the wfcoc flow: DeepSeek-Flash coordinator + routed models (Sonnet/GLM/Opus/DeepSeek); T=S6|S6-11, MERGE=owner; candidate-branch trial of S11-01/S11-02: TRIAL_GRANT=<abs private grant>
	@test -n "$(T)" || (echo "usage: make wfcoc T=S6|S6-11 [MERGE=owner]" && exit 1)
	@scripts/cook2-runner.sh --check $(T)
	@$(COOK2_AWAKE); exec "$$@" env WFC_FLOW=1 COOK2_ORCH=opencode COOK2_IMPLEMENTER=opencode $(if $(ORCH_MODEL)$(ORCH_PROVIDER),COOK2_OC_ORCH_MODEL="$(ORCH_MODEL)" COOK2_OC_ORCH_PROVIDER="$(ORCH_PROVIDER)") $(if $(TRIAL_GRANT),WFC_TRIAL_GRANT="$(TRIAL_GRANT)") $(if $(JEV_TASKS),JEV_TASKS="$(JEV_TASKS)") scripts/cook2-runner.sh $(T) $(or $(MERGE),auto)

wfcoc-bg: cook2-fresh ## make wfcoc detached from this terminal, output in .cook2/make-cook2-<T>.out
	@test -n "$(T)" || (echo "usage: make wfcoc-bg T=S6 [MERGE=owner]" && exit 1)
	@scripts/cook2-runner.sh --check $(T) >/dev/null
	@$(COOK2_AWAKE); d=$$(bash scripts/cook2-launch.sh shared) && mkdir -p "$$d" || exit 1; \
	nohup perl -MPOSIX -e 'setsid; exec @ARGV or die "exec $$ARGV[0]: $$!\n"' "$$@" env WFC_FLOW=1 COOK2_ORCH=opencode COOK2_IMPLEMENTER=opencode $(if $(ORCH_MODEL)$(ORCH_PROVIDER),COOK2_OC_ORCH_MODEL="$(ORCH_MODEL)" COOK2_OC_ORCH_PROVIDER="$(ORCH_PROVIDER)") $(if $(TRIAL_GRANT),WFC_TRIAL_GRANT="$(TRIAL_GRANT)") $(if $(JEV_TASKS),JEV_TASKS="$(JEV_TASKS)") scripts/cook2-runner.sh $(T) $(or $(MERGE),auto) > "$$d/make-cook2-$(T).out" 2>&1 < /dev/null &
	@echo "wfcoc $(T) started; make cook2-status T=$(T), stop with make cook2-stop T=$(T)"

.PHONY: wfcoc-jev wfcoc-jev-bg
# Jev is OFF by default (make wfcoc-jev-default MODE=off). These two targets switch the slice of Jev that only chooses
# models (scopes model,code_model) on for ONE target, then run the ordinary wfcoc flow. No controller scopes.
# The commas of a literal would split the arguments of $(or ...), so the default scopes live in a variable.
JEV_OPTIN_SCOPES := model,code_model
wfcoc-jev: cook2-fresh ## wfcoc with Jev model selection on for this target only: T=S6|S6-11 [MERGE=owner] [SCOPES=model,code_model]
	@test -n "$(T)" || (echo "usage: make wfcoc-jev T=S6|S6-11 [MERGE=owner]" && exit 1)
	@$(MAKE) --no-print-directory wfcoc-jev-config T=$(T) MODE=active SCOPES="$(or $(SCOPES),$(JEV_OPTIN_SCOPES))" >/dev/null
	@$(MAKE) --no-print-directory wfcoc T=$(T) $(if $(MERGE),MERGE=$(MERGE))

wfcoc-jev-bg: cook2-fresh ## make wfcoc-jev detached from this terminal, output in .cook2/make-cook2-<T>.out
	@test -n "$(T)" || (echo "usage: make wfcoc-jev-bg T=S6 [MERGE=owner]" && exit 1)
	@$(MAKE) --no-print-directory wfcoc-jev-config T=$(T) MODE=active SCOPES="$(or $(SCOPES),$(JEV_OPTIN_SCOPES))" >/dev/null
	@$(MAKE) --no-print-directory wfcoc-bg T=$(T) $(if $(MERGE),MERGE=$(MERGE))

wfcoc-usage: ## Token/cost per role and model plus leader wake-ups of a target, from numeric receipts: make wfcoc-usage T=S21 [ROOT=<sprint worktree>]
	@test -n "$(T)" || (echo "usage: make wfcoc-usage T=S21 [ROOT=../spamkt-cook2-s21]" && exit 1)
	@python3 scripts/wfcoc/usage-report.py $(T) --root "$(or $(ROOT),.)" --main-root "$$(dirname "$$(bash scripts/cook2-launch.sh shared)")"

wfcoc-status: ## Same view as cook2-status (T=S6)
	@$(MAKE) --no-print-directory cook2-status T=$(T)

wfcoc-test: ## Tests of the wfcoc router, dispatcher and code wrapper (host python3, no Docker, no real model)
	@python3 -m unittest discover -s scripts/wfcoc -p 'test_*.py'
	@bash scripts/wfcoc/test_dispatch.sh
	@bash scripts/wfcoc/test_phase_wfcoc.sh
	@bash scripts/wfcoc/test_task_pr.sh

.PHONY: wfcoc-jev-test wfcoc-jev-config wfcoc-jev-status

wfcoc-jev-test: ## Jev state/context/API/model-routing tests (host helpers, fake external models only)
	@python3 -m unittest discover -s scripts/wfcoc -p 'test_jev*.py'

.PHONY: wfcoc-quota-recover
wfcoc-quota-recover: ## After fixing a quota stop (new login, top-up, reset): expire the provider's holds and put the target's step back: T=S22-01 [PROVIDER=claude]
	@test -n "$(T)" || (echo "usage: make wfcoc-quota-recover T=S22-01 [PROVIDER=claude]" && exit 1)
	@python3 -I scripts/wfcoc/quota-recover.py $(T) --root "$(COOK2_WT)" --provider "$(or $(PROVIDER),claude)"

wfcoc-jev-config: ## Configure target-local Jev: MODE=off|shadow|active [SCOPES=...] [COORDINATOR=openai_sol]
	@test -n "$(T)" || (echo "usage: make wfcoc-jev-config T=S6-11 MODE=shadow [SCOPES=model,code_model]" && exit 1)
	@python3 scripts/wfcoc/jev-cli.py configure --state-dir "$$(bash scripts/cook2-launch.sh jev-dir $(T))" --mode "$(or $(MODE),off)" $(if $(SCOPES),--scopes "$(SCOPES)") $(if $(PROFILES),--profiles "$(PROFILES)") $(if $(COORDINATOR),--coordinator-profile "$(COORDINATOR)")

JEV_DEFAULT_SCOPES := model,code_model,planning_return,leader,phase
wfcoc-jev-default: ## Jev for every new wfcoc target of this checkout (copied into a target without its own config; trials excluded): MODE=active|off (required) [SCOPES=...]
	@test -n "$(MODE)" || (echo "usage: make wfcoc-jev-default MODE=active|off" && exit 1)
	@python3 scripts/wfcoc/jev-cli.py configure --state-dir "$$(bash scripts/cook2-launch.sh shared)/jev-default" --mode "$(MODE)" --scopes "$(if $(SCOPES),$(SCOPES),$(JEV_DEFAULT_SCOPES))" $(if $(PROFILES),--profiles "$(PROFILES)") $(if $(COORDINATOR),--coordinator-profile "$(COORDINATOR)")
	@cat "$$(bash scripts/cook2-launch.sh shared)/jev-default/config.json"

wfcoc-jev-status: ## Show target-local Jev capabilities/configuration; does not call an external model
	@test -n "$(T)" || (echo "usage: make wfcoc-jev-status T=S6-11" && exit 1)
	@python3 scripts/wfcoc/jev-cli.py status --state-dir "$$(bash scripts/cook2-launch.sh jev-dir $(T))"

workflow-stable-ocfull: cook2-fresh ## workflow-stable-bg with OpenCode in EVERY role (models by role, models.json "opencode": DeepSeek Flash orchestrates and does sonnet-tier work, GLM 5.3 brainstorms, plans and reviews R3) (orchestrate, brainstorm, plan, code, review); also what a run falls back to when Claude hits its usage limit if the owner switched make workflow-stable-fallback V=on
	@test -n "$(T)" || (echo "usage: make workflow-stable-ocfull T=S6|S6-11 [MERGE=owner] [OC_MODEL=<model> [OC_PROVIDER=opencode-go]]" && exit 1)
	@COOK2_ORCH=opencode COOK2_IMPLEMENTER=opencode $(if $(OC_MODEL),COOK2_OC_MODEL="$(OC_MODEL)" COOK2_OC_PROVIDER="$(or $(OC_PROVIDER),opencode-go)") $(MAKE) --no-print-directory workflow-stable-bg T=$(T) $(if $(MERGE),MERGE=$(MERGE))

cpuset-free: ## Give every CPU back to the containers the sprint gate pinned (the gate does it itself when it ends; for a gate killed with SIGKILL)
	@bash scripts/cpuset-guard.sh free

workflow-stable-fallback: ## Owner switch: on|off = when Claude hits its usage limit the run continues on full OpenCode (unsandboxed third-party orchestrator) instead of waiting for the reset. Default off. Usage: make workflow-stable-fallback V=on
	@d=$$(bash scripts/cook2-launch.sh shared); case "$(V)" in on|off) mkdir -p "$$d" && printf '%s\n' "$(V)" > "$$d/limit-fallback" && echo "limit fallback: $(V) (.cook2/limit-fallback; takes effect at the next Claude limit, running runners read it then)" ;; *) echo "usage: make workflow-stable-fallback V=on|off (now: $$(cat "$$d/limit-fallback" 2>/dev/null || echo off))"; exit 1 ;; esac

cook2-stop: ## Stop the /cook2 runner of T: closes its session, leftover helpers and containers, stops its stack
	@test -n "$(T)" || (echo "usage: make cook2-stop T=S2" && exit 1)
	@# a sprint leader is not stopped while its sprint is not finished (owner rule 11/12/2026): restart it instead, or FORCE=1 (owner)
	@if echo "$(T)" | grep -qE '^S[0-9]+$$' && [ "$(FORCE)" != 1 ] && ! bash scripts/workflow-stable/finished.sh sprint $(T) >/dev/null 2>&1; then \
	  echo "cook2-stop: leader $(T) chưa xong sprint nên không dừng (luật 11/12/2026). Nạp code mới: scripts/workflow-stable/restart-runner.sh $(T) --reload từ checkout có code mới (chờ leader rảnh, tiếp tục đúng phiên). Chủ dự án muốn dừng hẳn: make cook2-stop T=$(T) FORCE=1"; exit 1; fi
	@pid=$$(cat "$(COOK2_WT)/.cook2/$(T)/runner/lock/pid" 2>/dev/null); \
	if [ -n "$$pid" ] && kill -TERM "$$pid" 2>/dev/null; then echo "stopping cook2 runner $$pid"; else echo "no cook2 runner for $(T)"; fi

cook2-status: ## Where /cook2 is now: state, last events, open cook2-trial PRs, runner log (T=S2)
	@test -n "$(T)" || (echo "usage: make cook2-status T=S2" && exit 1)
	@if [ -d "$(COOK2_WT)" ]; then cd "$(COOK2_WT)" && scripts/cook2-progress.sh status $(T); else echo "no cook2 worktree $(COOK2_WT)"; fi

cook2-check: ## Check the tools make cook2 needs (claude, gh, docker, python3 + tzdata, curl, perl)
	@scripts/cook2-runner.sh --check

# Parallel lanes (ported from workshopman-crm, 24/11/2026; cook2 SKILL.md "Song song"): a sprint target is the leader and
# opens one lane per task (scripts/cook2-lanes.sh spawn), at most COOK2_MAX_PARALLEL (3) lanes + the leader.
cook2-lanes: ## How many cook2 lanes run now: task, step, session name of each, claims
	@scripts/cook2-lanes.sh status

cook2-board: ## Sprint board of the lanes (T=S6): running, hung, waiting for the owner; HEAL=1 restarts hung lanes
	@test -n "$(T)" || (echo "usage: make cook2-board T=S6 [HEAL=1]" && exit 1)
	@scripts/workflow-stable/sprint-board.sh $(T) $(if $(HEAL),--heal)

cook2-account: ## Pinned Claude account of this repo (warns when this shell is another login), each live cook2 runner with its account, paused runs
	@scripts/cook2-account.sh status

cook2-pause: ## Stop every cook2 runner and session of this repo, keep worktrees/PRs/state (continue with cook2-switch)
	@scripts/cook2-account.sh pause

cook2-switch: ## Continue the paused cook2 runs on another Claude account: A=acc2 (none = this shell's CLAUDE_CONFIG_DIR)
	@scripts/cook2-account.sh switch $(A)

clean: ## Stop and DELETE this Compose project's volumes (database included)
	$(COMPOSE) --profile '*' down -v --remove-orphans
