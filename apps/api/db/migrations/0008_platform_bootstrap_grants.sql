-- Hand-written (S1-03b; CLAUDE.md invariant 1 exception 3, docs/plan/erd.md §2, tenant-data skill).
-- No table changes, so there is no drizzle snapshot for this migration (as 0005): drizzle-kit keeps
-- diffing from the latest one. spa_platform is provisioned by 010-roles.sh (make migrate / fresh
-- volume), which runs before this migration; without the role it fails, as 0006 does for spa_relay.
--
-- spa_platform, the Super Admin role, gets only what tenant bootstrap needs before provision_tenant
-- (S1-16), and nothing else:
--   - tenants: INSERT only. No SELECT (so no RETURNING, no upsert), no UPDATE, no DELETE. The row is
--     still bound by the ordinary tenant_isolation policy (TO public, FORCE RLS): an INSERT needs
--     app.tenant_id set (withPlatformTenant) and passes WITH CHECK only for that tenant. Temporary:
--     S1-16 replaces it with EXECUTE on provision_tenant.
--   - tenant_domains: SELECT, INSERT, DELETE (the global routing directory, RLS-exempt: hostname ->
--     tenant_id only). No UPDATE: a hostname moves by delete + insert.
-- No grant on branches, keys, audit_logs, outbox_events or any other table, sequence or function.
-- spa_app keeps its current grants on tenants for now (fixtures and seed still create tenants as
-- spa_app); a later S1-03 migration revokes its INSERT and DELETE. The REVOKEs make a re-run explicit.
REVOKE ALL ON TABLE "tenants" FROM spa_platform;
--> statement-breakpoint
GRANT INSERT ON TABLE "tenants" TO spa_platform;
--> statement-breakpoint
REVOKE ALL ON TABLE "tenant_domains" FROM spa_platform;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "tenant_domains" TO spa_platform;
