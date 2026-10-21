-- Audit partition maintenance (S0-07c, CLAUDE.md invariant 8). Run with psql as spa_migrator, the
-- owner of audit_logs, in the Compose `migrate` service (the only container holding that password):
--   make audit-partitions        ensure the current UTC month + 3 (idempotent), then check the runway
--   make audit-partitions-check  check only, creates nothing (for alerting)
--   make migrate                 runs the ensure + check after the migrations
-- psql variables: check_only (on|off, default off), min_months (default 2, AUDIT_MIN_MONTHS in make).
--
-- Why: audit_logs has no DEFAULT partition, by design. Once the last partition's month starts
-- without a successor, every audit write of the next month fails (23514) and rolls back the business
-- operation that wrote it. audit_logs_ensure_partitions() keeps the current month + 3 created; the
-- runway check fails (exit code 3) when fewer than min_months months after the current UTC month are
-- covered, which normally means the daily run has been failing for weeks.
--
-- Production: run `make audit-partitions` once a day from the deployment checkout, as the deploy user
-- (Docker access, no database superuser), e.g. a systemd timer (paths are examples):
--   spamkt-audit-partitions.service  [Service] Type=oneshot, WorkingDirectory=/srv/spamkt,
--                                    Environment=TOOLS_BUILD=, ExecStart=/usr/bin/make audit-partitions
--   spamkt-audit-partitions.timer    [Timer] OnCalendar=*-*-* 00:15:00 UTC, Persistent=true,
--                                    RandomizedDelaySec=10m
-- (or cron: `15 0 * * * cd /srv/spamkt && TOOLS_BUILD= make audit-partitions`). Alert on a failed
-- run (unit failure / non-zero exit) and, independently of the job, on the monitoring query
--   SELECT audit_logs_partition_runway() < 2;      -- true: page someone (runs as spa_migrator)
-- Runs are safe to repeat and to overlap: an advisory lock serialises them, existing partitions are
-- verified rather than trusted (55000 on a malformed one: fix it with a reviewed migration), and a
-- run that hits lock_timeout (3s, 55P03) changes nothing; the next run retries. Never add a DEFAULT
-- partition and never detach or drop partitions here: retention is an owner decision (#90).
\set ON_ERROR_STOP 1
\set VERBOSITY terse
\if :{?check_only}
\else
\set check_only off
\endif
\if :{?min_months}
\else
\set min_months 2
\endif

\if :check_only
\else
-- Autocommit: the function runs and commits in its own transaction.
SELECT audit_logs_ensure_partitions() AS created_partition;
\endif

SELECT audit_logs_partition_runway() AS runway, audit_logs_partition_runway() >= :'min_months'::int AS ok
\gset
\echo audit-partitions: :runway month(s) partitioned after the current UTC month (minimum :min_months)
\if :ok
\else
\warn audit-partitions: ALERT: audit_logs runway below :min_months month(s); audit writes fail once it is exhausted
-- A failing statement under ON_ERROR_STOP makes psql exit with status 3.
DO $$ BEGIN RAISE EXCEPTION 'audit_logs partition runway below minimum' USING ERRCODE = '55000'; END $$;
\endif
