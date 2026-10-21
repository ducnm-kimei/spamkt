-- Audit partition maintenance (S0-07c, CLAUDE.md invariant 8). Run with psql as spa_migrator, the
-- owner of audit_logs, against an already running database (it never starts one).
-- Dev, in the Compose `migrate` service (the only container holding that password):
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
-- Runs are safe to repeat and to overlap: an advisory lock serialises them, existing partitions are
-- verified rather than trusted (55000 on a malformed one: fix it with a reviewed migration), and a
-- run that hits lock_timeout (3s, 55P03) changes nothing; the next run retries. Never add a DEFAULT
-- partition and never detach or drop partitions here: retention is an owner decision (#90).
--
-- Production invocation (owner decision on PR #93: a systemd timer on the server; a failed unit is the
-- alert, Prometheus/Grafana later). The job runs psql against the database that is already running;
-- it never starts, recreates or waits for postgres. The command, from any host or container with
-- psql, this file and network access to the database:
--   psql --no-psqlrc -q -v ON_ERROR_STOP=1 -v min_months=2 \
--        -h <db host> -p <db port> -U spa_migrator -d <db name> -f apps/api/db/maintenance/audit-partitions.sql
-- spa_migrator's password comes from the deployment's secret handling (a passfile or PGPASSWORD
-- from a root-only EnvironmentFile, never on the command line). Exit status: 0 ok; 2 database
-- unreachable; 3 runway below min_months or a failed statement. Any non-zero status fails the unit.
-- Example units (ExecStart= wrapped here for width; paths, image and network names are placeholders
-- for the future deploy config):
--   /etc/systemd/system/spamkt-audit-partitions.service
--     [Unit]     Description=spamkt audit_logs partition maintenance
--     [Service]  Type=oneshot
--                EnvironmentFile=/etc/spamkt/audit-partitions.env
--                ExecStart=/usr/bin/docker run --rm --network <compose network> --env-file
--                  /etc/spamkt/audit-partitions.env -v /srv/spamkt/apps/api/db/maintenance:/m:ro
--                  postgres:16-alpine psql --no-psqlrc -q -v ON_ERROR_STOP=1 -v min_months=2
--                  -f /m/audit-partitions.sql
--   /etc/systemd/system/spamkt-audit-partitions.timer
--     [Timer]    OnCalendar=*-*-* 00:15:00 UTC
--                Persistent=true
--                RandomizedDelaySec=10m
--     [Install]  WantedBy=timers.target
-- audit-partitions.env (mode 0600, root): PGHOST, PGPORT, PGDATABASE, PGUSER=spa_migrator, PGPASSWORD.
-- Persistent=true runs a missed day at boot. Enable with
-- `systemctl enable --now spamkt-audit-partitions.timer`; alert on the unit entering `failed`
-- (OnFailure= or the monitoring of failed units). Independently of the job, the monitoring
-- query, once a monitoring role exists (follow-up), alerts on
--   SELECT audit_logs_partition_runway() < 2;      -- true: alert (runs as spa_migrator)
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

SELECT audit_logs_partition_runway() AS runway
\gset
SELECT :runway >= :'min_months'::int AS ok
\gset
\echo audit-partitions: :runway month(s) partitioned after the current UTC month (minimum :min_months)
\if :ok
\else
\warn audit-partitions: ALERT: audit_logs runway below :min_months month(s); audit writes fail once it is exhausted
-- A failing statement under ON_ERROR_STOP makes psql exit with status 3.
DO $$ BEGIN RAISE EXCEPTION 'audit_logs partition runway below minimum' USING ERRCODE = '55000'; END $$;
\endif
