// The catalog snapshot the safety validator checks, read by ONE set-based query (CATALOG_SQL) in a
// single statement snapshot, whatever the number of tables. readCatalog takes an injected query
// function, so the spa_app test (test/db/rls-safety.test.ts) and the rollback fixtures
// (db-catalog-fixtures.ts, run through psql as spa_migrator or the superuser) use the same SQL.
// Runtime roles are evaluated explicitly by name, never as current_user: a migrator or superuser
// connection still reports spa_app's and spa_relay's privileges. No Vitest import (plain Node).
import { ALL_PRIVILEGES, COLUMN_PRIVILEGES, RUNTIME_ROLES } from './db-safety-contract.ts';

export interface RoleFlags {
  name: string;
  superuser: boolean;
  bypassRls: boolean;
  createDb: boolean;
  createRole: boolean;
  replication: boolean;
}

/** A runtime role that exists, with everything it reaches besides relation privileges. */
export interface RoleRow extends RoleFlags {
  /** Every role it is a member of (pg_auth_members, recursively, any INHERIT/SET option). */
  memberOf: RoleFlags[];
  /** CREATE / TEMPORARY on the current database. */
  databasePrivileges: string[];
  /** Objects it owns (pg_shdepend), in any schema, this database or shared. */
  owned: string[];
  /** Objects owned by another role it is a member of. */
  ownedByMemberships: string[];
  /** Schemas where it has CREATE. */
  createSchemas: string[];
}

export interface PolicyRow {
  name: string;
  /** pg_policy.polcmd: '*' (ALL), 'r' (SELECT), 'a' (INSERT), 'w' (UPDATE), 'd' (DELETE). */
  cmd: '*' | 'r' | 'a' | 'w' | 'd';
  permissive: boolean;
  /** Runtime roles it applies to: through PUBLIC or a role whose privileges they have. */
  appliesTo: string[];
  using: string | null;
  check: string | null;
}

/** An effective privilege of a runtime role: table level (column null) or on one column only. */
export interface GrantRow {
  role: string;
  privilege: string;
  column: string | null;
  grantable: boolean;
}

export interface RelationRow {
  schema: string;
  name: string;
  /** pg_class.relkind: r table (incl. partitions), p partitioned, f foreign, v view, m matview. */
  kind: 'r' | 'p' | 'f' | 'v' | 'm';
  hasTenantId: boolean;
  /** format_type of tenant_id, null without the column. */
  tenantIdType: string | null;
  tenantIdNotNull: boolean;
  rls: boolean;
  force: boolean;
  /** Views only: reloptions has security_invoker set to true. */
  securityInvoker: boolean;
  policies: PolicyRow[];
  /** Effective privileges of every runtime role (direct, PUBLIC or membership). */
  grants: GrantRow[];
  /** Privileges granted to PUBLIC itself (ACL grantee 0), on the table or on any column. */
  publicPrivileges: string[];
  /** `role-PRIVILEGE` of every other ACL grantee: not the owner, PUBLIC or a runtime role. */
  otherGrants: string[];
}

export interface SequenceRow {
  id: string;
  /** `role-PRIVILEGE` effective for a runtime role, `PUBLIC-PRIVILEGE` granted to PUBLIC. */
  grants: string[];
}

export interface DefinerRow {
  /** `schema.name(type, type)`, see SIGNATURE_SQL. */
  signature: string;
  /** The owner is a superuser or has BYPASSRLS. */
  ownerElevated: boolean;
  /** Runtime roles with EXECUTE on it. */
  executableBy: string[];
  /** Relations with a trigger calling it (whoever can write them). */
  triggerOn: string[];
}

export interface DefaultAclRow {
  role: string;
  /** null: every schema. */
  schema: string | null;
  /** pg_default_acl.defaclobjtype: r table, S sequence, f function, T type, n schema. */
  type: string;
  grantee: string;
  privilege: string;
}

export interface CatalogSnapshot {
  currentUser: string;
  /** The runtime roles that exist. */
  roles: RoleRow[];
  /** Non-system relations of kinds r, p, f, v, m, with or without tenant_id or privileges. */
  relations: RelationRow[];
  sequences: SequenceRow[];
  /** Every SECURITY DEFINER function in non-system schemas. */
  definerFunctions: DefinerRow[];
  /** Inheritance / partition edges between non-system relations. */
  partitions: { parent: string; child: string }[];
  /** Foreign keys whose ON DELETE / ON UPDATE writes the referencing table (CASCADE, SET ...). */
  cascades: { referenced: string; referencing: string }[];
  /** app.tenant_id defaults for this database (pg_db_role_setting), e.g. `role spa_app`. */
  tenantSettings: string[];
  /**
   * app.tenant_id of the reading session (missing_ok): read first on a fresh connection, anything
   * but NULL or '' is a default from some source (ALTER SYSTEM, postgresql.conf, settings above).
   */
  sessionTenantId: string | null;
  /** Non-system functions whose SET clause (proconfig) sets app.tenant_id. */
  functionTenantSettings: string[];
  defaultAcls: DefaultAclRow[];
}

// Reserved PostgreSQL namespaces: catalogs, information_schema, pg_toast, pg_temp_N, ...
const nonSystem = (n: string) => `${n}.nspname <> 'information_schema' AND ${n}.nspname !~ '^pg_'`;
const literals = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');
const ROLE_FLAGS = (r: string) => `'name', ${r}.rolname, 'superuser', ${r}.rolsuper,
  'bypassRls', ${r}.rolbypassrls, 'createDb', ${r}.rolcreatedb, 'createRole', ${r}.rolcreaterole,
  'replication', ${r}.rolreplication`;
const relId = (n: string, c: string) => `${n}.nspname || '.' || ${c}.relname`;
/** The DEFINER_FUNCTIONS key of pg_proc p in pg_namespace n: argument types only. */
export const SIGNATURE_SQL = `format('%I.%I(%s)', n.nspname, p.proname, oidvectortypes(p.proargtypes))`;
const agg = (expr: string, from: string, order = '1') =>
  `(SELECT coalesce(jsonb_agg(x.v ORDER BY x.o), '[]') FROM (SELECT ${expr} AS v, ${order} AS o ${from}) x)`;
const TENANT_SETTING = `lower(split_part(cfg, '=', 1)) = 'app.tenant_id'`;

/** One row, one column `snapshot` (jsonb): the whole CatalogSnapshot. */
export const CATALOG_SQL = `WITH
  runtime AS (SELECT oid, rolname FROM pg_roles WHERE rolname IN (${literals(RUNTIME_ROLES.map((r) => r.name))})),
  privs(p) AS (SELECT unnest(ARRAY[${literals(ALL_PRIVILEGES)}])),
  db AS (SELECT oid FROM pg_database WHERE datname = current_database()),
  objects(object, owner) AS (
    SELECT 'relation ' || c.oid::regclass::text, c.relowner FROM pg_class c
    UNION ALL SELECT 'schema ' || n.nspname, n.nspowner FROM pg_namespace n
    UNION ALL SELECT 'function ' || p.oid::regprocedure::text, p.proowner FROM pg_proc p)
SELECT jsonb_build_object(
  'currentUser', current_user,
  'sessionTenantId', current_setting('app.tenant_id', true),
  'roles', ${agg(
    `jsonb_build_object(${ROLE_FLAGS('r')},
      'memberOf', (WITH RECURSIVE m(oid) AS (
          SELECT a.roleid FROM pg_auth_members a WHERE a.member = r.oid
          UNION SELECT a.roleid FROM pg_auth_members a JOIN m ON a.member = m.oid)
        SELECT coalesce(jsonb_agg(jsonb_build_object(${ROLE_FLAGS('mr')}) ORDER BY mr.rolname), '[]')
          FROM pg_roles mr JOIN m ON mr.oid = m.oid),
      'databasePrivileges', to_jsonb(ARRAY(SELECT p FROM unnest('{CREATE,TEMPORARY}'::text[]) AS p
          WHERE has_database_privilege(r.oid, current_database(), p))),
      'owned', to_jsonb(ARRAY(SELECT pg_describe_object(d.classid, d.objid, d.objsubid)
          FROM pg_shdepend d WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = r.oid
           AND d.deptype = 'o' AND d.dbid IN (0, (SELECT oid FROM db)) ORDER BY 1)),
      'ownedByMemberships', to_jsonb(ARRAY(SELECT o.object || ' (owner ' || pg_get_userbyid(o.owner) || ')'
          FROM objects o WHERE o.owner <> r.oid AND pg_has_role(r.oid, o.owner, 'MEMBER') ORDER BY 1)),
      'createSchemas', to_jsonb(ARRAY(SELECT n.nspname FROM pg_namespace n
          WHERE has_schema_privilege(r.oid, n.oid, 'CREATE') ORDER BY 1)))`,
    'FROM pg_roles r JOIN runtime ON runtime.oid = r.oid',
    'r.rolname',
  )},
  'relations', ${agg(
    `jsonb_build_object('schema', n.nspname, 'name', c.relname, 'kind', c.relkind,
      'hasTenantId', ta.attnum IS NOT NULL,
      'tenantIdType', format_type(ta.atttypid, ta.atttypmod),
      'tenantIdNotNull', coalesce(ta.attnotnull, false),
      'rls', c.relrowsecurity, 'force', c.relforcerowsecurity,
      'securityInvoker', EXISTS (SELECT 1 FROM unnest(c.reloptions) AS o
                                  WHERE o ~* '^security_invoker=(t|tr|tru|true|y|ye|yes|on|1)$'),
      'policies', ${agg(
        `jsonb_build_object('name', pol.polname, 'cmd', pol.polcmd, 'permissive', pol.polpermissive,
          'appliesTo', to_jsonb(ARRAY(SELECT rt.rolname FROM runtime rt
             WHERE '{0}'::oid[] && pol.polroles OR EXISTS (
               SELECT 1 FROM unnest(pol.polroles) AS pr(oid)
                WHERE pr.oid <> 0 AND pg_has_role(rt.oid, pr.oid, 'USAGE')) ORDER BY 1)),
          'using', pg_get_expr(pol.polqual, pol.polrelid),
          'check', pg_get_expr(pol.polwithcheck, pol.polrelid))`,
        'FROM pg_policy pol WHERE pol.polrelid = c.oid',
        'pol.polname',
      )},
      'grants', ${agg(
        `jsonb_build_object('role', g.role, 'privilege', g.privilege, 'column', g.col,
          'grantable', g.grantable)`,
        `FROM (SELECT rt.rolname AS role, privs.p AS privilege, NULL::text AS col,
                      has_table_privilege(rt.oid, c.oid, privs.p || ' WITH GRANT OPTION') AS grantable
                 FROM runtime rt, privs WHERE has_table_privilege(rt.oid, c.oid, privs.p)
               UNION ALL
               SELECT rt.rolname, privs.p, a.attname::text,
                      has_column_privilege(rt.oid, c.oid, a.attnum, privs.p || ' WITH GRANT OPTION')
                 FROM runtime rt, privs, pg_attribute a
                WHERE privs.p IN (${literals(COLUMN_PRIVILEGES)})
                  AND a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                  AND NOT has_table_privilege(rt.oid, c.oid, privs.p)
                  AND has_column_privilege(rt.oid, c.oid, a.attnum, privs.p)) g`,
        `g.role || g.privilege || coalesce(g.col, '')`,
      )},
      'publicPrivileges', to_jsonb(ARRAY(SELECT DISTINCT e.privilege_type FROM (
          SELECT (aclexplode(c.relacl)).* UNION ALL SELECT (aclexplode(att.attacl)).*
            FROM pg_attribute att WHERE att.attrelid = c.oid AND att.attacl IS NOT NULL) e
         WHERE e.grantee = 0 ORDER BY 1)),
      'otherGrants', to_jsonb(ARRAY(SELECT DISTINCT pg_get_userbyid(e.grantee) || '-' || e.privilege_type
          FROM (SELECT (aclexplode(c.relacl)).* UNION ALL SELECT (aclexplode(att.attacl)).*
                  FROM pg_attribute att WHERE att.attrelid = c.oid AND att.attacl IS NOT NULL) e
         WHERE e.grantee <> 0 AND e.grantee <> c.relowner
           AND e.grantee NOT IN (SELECT oid FROM runtime) ORDER BY 1)))`,
    `FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attribute ta ON ta.attrelid = c.oid AND ta.attname = 'tenant_id'
                                AND ta.attnum > 0 AND NOT ta.attisdropped
      WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm') AND ${nonSystem('n')}`,
    relId('n', 'c'),
  )},
  'sequences', ${agg(
    `jsonb_build_object('id', ${relId('n', 'c')}, 'grants', to_jsonb(ARRAY(
       SELECT rt.rolname || '-' || p FROM runtime rt, unnest('{USAGE,SELECT,UPDATE}'::text[]) AS p
        WHERE has_sequence_privilege(rt.oid, c.oid, p)
       UNION SELECT 'PUBLIC-' || e.privilege_type FROM aclexplode(c.relacl) e WHERE e.grantee = 0
       ORDER BY 1)))`,
    `FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'S' AND ${nonSystem('n')}`,
    relId('n', 'c'),
  )},
  'definerFunctions', ${agg(
    `jsonb_build_object('signature', ${SIGNATURE_SQL}, 'ownerElevated', o.rolsuper OR o.rolbypassrls,
       'executableBy', to_jsonb(ARRAY(SELECT rt.rolname FROM runtime rt
          WHERE has_function_privilege(rt.oid, p.oid, 'EXECUTE') ORDER BY 1)),
       'triggerOn', to_jsonb(ARRAY(SELECT DISTINCT ${relId('tn', 'tc')} FROM pg_trigger t
          JOIN pg_class tc ON tc.oid = t.tgrelid JOIN pg_namespace tn ON tn.oid = tc.relnamespace
         WHERE t.tgfoid = p.oid ORDER BY 1)))`,
    `FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_roles o ON o.oid = p.proowner
      WHERE p.prosecdef AND ${nonSystem('n')}`,
    SIGNATURE_SQL,
  )},
  'partitions', ${agg(
    `jsonb_build_object('parent', ${relId('pn', 'pc')}, 'child', ${relId('cn', 'cc')})`,
    `FROM pg_inherits i JOIN pg_class pc ON pc.oid = i.inhparent
       JOIN pg_namespace pn ON pn.oid = pc.relnamespace JOIN pg_class cc ON cc.oid = i.inhrelid
       JOIN pg_namespace cn ON cn.oid = cc.relnamespace
      WHERE pc.relkind IN ('r', 'p', 'f') AND ${nonSystem('pn')} AND ${nonSystem('cn')}`,
    `${relId('pn', 'pc')} || ' ' || ${relId('cn', 'cc')}`,
  )},
  'cascades', ${agg(
    `jsonb_build_object('referenced', ${relId('fn', 'fc')}, 'referencing', ${relId('kn', 'kc')})`,
    `FROM pg_constraint k JOIN pg_class kc ON kc.oid = k.conrelid
       JOIN pg_namespace kn ON kn.oid = kc.relnamespace JOIN pg_class fc ON fc.oid = k.confrelid
       JOIN pg_namespace fn ON fn.oid = fc.relnamespace
      WHERE k.contype = 'f' AND (k.confdeltype IN ('c', 'n', 'd') OR k.confupdtype IN ('c', 'n', 'd'))`,
    `${relId('fn', 'fc')} || ' ' || ${relId('kn', 'kc')}`,
  )},
  'tenantSettings', ${agg(
    `CASE WHEN s.setrole = 0 THEN 'all roles' ELSE 'role ' || pg_get_userbyid(s.setrole) END
       || CASE WHEN s.setdatabase = 0 THEN '' ELSE ' in current database' END`,
    `FROM pg_db_role_setting s WHERE s.setdatabase IN (0, (SELECT oid FROM db))
       AND EXISTS (SELECT 1 FROM unnest(s.setconfig) AS cfg WHERE ${TENANT_SETTING})`,
    's.setrole::text || s.setdatabase::text',
  )},
  'functionTenantSettings', ${agg(
    SIGNATURE_SQL,
    `FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE ${nonSystem('n')} AND EXISTS (SELECT 1 FROM unnest(p.proconfig) AS cfg WHERE ${TENANT_SETTING})`,
    SIGNATURE_SQL,
  )},
  'defaultAcls', ${agg(
    `jsonb_build_object('role', pg_get_userbyid(d.defaclrole), 'schema', n.nspname,
       'type', d.defaclobjtype, 'privilege', e.privilege_type,
       'grantee', CASE WHEN e.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(e.grantee) END)`,
    `FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace,
          aclexplode(d.defaclacl) e`,
    `pg_get_userbyid(d.defaclrole) || coalesce(n.nspname, '') || d.defaclobjtype::text || e.grantee::text || e.privilege_type`,
  )}
) AS snapshot`;

export type Query = (text: string) => Promise<Record<string, unknown>[]>;

/** The snapshot from a CATALOG_SQL result value (jsonb from pg, or its text from psql). */
export function parseSnapshot(value: unknown): CatalogSnapshot {
  const snapshot = (typeof value === 'string' ? JSON.parse(value) : value) as CatalogSnapshot;
  if (!Array.isArray(snapshot?.relations) || typeof snapshot.currentUser !== 'string') {
    throw new Error('catalog snapshot: unexpected shape');
  }
  return snapshot;
}

/** Reads the catalog through `query` (any connection: spa_app, spa_migrator or superuser). */
export async function readCatalog(query: Query): Promise<CatalogSnapshot> {
  const rows = await query(CATALOG_SQL);
  if (rows.length !== 1) throw new Error(`catalog snapshot: ${rows.length} rows`);
  return parseSnapshot(rows[0]!.snapshot);
}
