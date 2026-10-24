// The pure catalog safety validator (CLAUDE.md invariants 1, 3 and 8): a CatalogSnapshot in, every
// violation out as a sorted list of `category: subject` (empty means safe). Fed by the live spa_app
// test, by synthetic rows, and by the rollback fixtures of db-catalog-fixtures.ts. No Vitest import.
//
// Policies are checked structurally: a permissive policy that applies to spa_app may only use the
// tenant predicate (TENANT_SHAPE), an ALL or UPDATE policy must state both USING and WITH CHECK
// (no reliance on PostgreSQL's fallback), and every command spa_app holds a privilege for must be
// covered. Per-table behaviour (rows of tenant B invisible from tenant A) is test/isolation's job.
import type {
  CatalogSnapshot,
  GrantRow,
  PolicyRow,
  RelationRow,
  RoleFlags,
  RoleRow,
} from './db-catalog.ts';
import {
  APP_ROLE,
  COMMANDS,
  PLATFORM_ROLE,
  FORBIDDEN_PRIVILEGES,
  RUNTIME_ROLES,
  TENANT_SHAPE,
  normalizeExpression,
  type Command,
  type Lists,
  type Names,
  type PrivilegeContract,
} from './db-safety-contract.ts';

export interface ValidateOptions {
  lists?: Partial<Lists>;
  /** Deny-by-default runtime role privileges; omitted, only the generic privilege rules apply. */
  contract?: PrivilegeContract;
  /** Allowed sequence privileges (`schema.sequence` -> `role-PRIVILEGE`); default none. */
  sequences?: Readonly<Record<string, readonly string[]>>;
  /** Exact predicates accepted besides TENANT_SHAPE (the live reference deparse). */
  accepted?: ReadonlySet<string>;
  /** The role the connection must be; omitted when a migrator or superuser reads the catalog. */
  connectedAs?: string;
}

const POLICY_COMMANDS: Record<PolicyRow['cmd'], readonly Command[]> = {
  '*': COMMANDS,
  r: ['SELECT'],
  a: ['INSERT'],
  w: ['UPDATE'],
  d: ['DELETE'],
};
const VIEW_KINDS = new Set(['v', 'm']);
const WRITES = new Set(['INSERT', 'UPDATE', 'DELETE']);
export const RELATION_KEY = /^[^.\s]+\.[^.\s]+$/;
export const FUNCTION_KEY = /^[^.\s]+\.[^.\s(]+\(.*\)$/;
const POLICY_KEY = /^[^.\s]+\.[^.\s]+\.[^.\s]+$/;

export const matchesShape = (expr: string | null) =>
  expr !== null && TENANT_SHAPE.test(normalizeExpression(expr));

function mapProblems(name: string, map: Names, key: RegExp): string[] {
  return Object.entries(map)
    .filter(([entry, reason]) => !key.test(entry) || reason.trim() === '')
    .map(([entry]) => `bad-${name}: ${entry}`);
}

/** Malformed list or contract entries. */
export function listProblems(lists: Lists, contract: PrivilegeContract = {}): string[] {
  const known = new Set(RUNTIME_ROLES.map((r) => r.name));
  return [
    ...mapProblems('exemption', lists.exempt, RELATION_KEY),
    ...mapProblems('global-table', lists.globals, RELATION_KEY),
    ...mapProblems('definer-function', lists.definers, FUNCTION_KEY),
    ...mapProblems('policy-exception', lists.policies, POLICY_KEY),
    ...Object.entries(contract).flatMap(([role, tables]) => [
      ...(known.has(role) ? [] : [`bad-contract-role: ${role}`]),
      ...Object.entries(tables).flatMap(([id, c]) => [
        ...(RELATION_KEY.test(id) ? [] : [`bad-contract-relation: ${role} ${id}`]),
        // An RLS-exempt table may list privileges for spa_platform only (S1-03); spa_app and
        // spa_relay reach it through a reviewed definer function, never a grant.
        ...(Object.hasOwn(lists.exempt, id) && role !== PLATFORM_ROLE
          ? [`bad-contract-exempt-${role}: ${id}`]
          : []),
        ...[...(c.table ?? []), ...Object.keys(c.columns ?? {})]
          .filter((p) => FORBIDDEN_PRIVILEGES.has(p))
          .map((p) => `bad-contract-${role}-${p}: ${id}`),
      ]),
    ]),
  ];
}

function flagProblems(role: RoleFlags): string[] {
  const flags = [
    ['superuser', role.superuser],
    ['bypassrls', role.bypassRls],
    ['createdb', role.createDb],
    ['createrole', role.createRole],
    ['replication', role.replication],
  ] as const;
  return flags.filter(([, on]) => on).map(([flag]) => `role-${flag}: ${role.name}`);
}

function roleProblems(role: RoleRow): string[] {
  const { name } = role;
  return [
    ...flagProblems(role),
    // Any membership is refused, like 010-roles.sh: even NOINHERIT / SET-only grants other rights.
    ...role.memberOf.flatMap((member) => [
      `role-membership-${name}: ${member.name}`,
      ...(member.name.startsWith('pg_')
        ? [`role-member-of-predefined-${name}: ${member.name}`]
        : []),
      ...flagProblems(member),
    ]),
    ...role.databasePrivileges.map((p) => `database-privilege-${name}-${p}: current`),
    ...role.owned.map((object) => `owns-${name}: ${object}`),
    // Membership in an owner role gives its rights (DDL, ALTER ... DISABLE RLS) without owning.
    ...role.ownedByMemberships.map((object) => `member-of-owner-${name}: ${object}`),
    ...role.createSchemas.map((schema) => `create-schema-${name}: ${schema}`),
  ];
}

const privilegesOf = (r: RelationRow, role: string) => [
  ...new Set(r.grants.filter((g) => g.role === role).map((g) => g.privilege)),
];

/**
 * Relations whose triggers a runtime role's writes can fire: the writable ones, then (cycle-safe)
 * partition ancestors and descendants (routing, cloned row triggers) and the referencing side of
 * ON DELETE / ON UPDATE actions.
 */
function reachedByWrites(snapshot: CatalogSnapshot): Set<string> {
  const edges = new Map<string, string[]>();
  const edge = (from: string, to: string) => edges.set(from, [...(edges.get(from) ?? []), to]);
  for (const { parent, child } of snapshot.partitions) {
    edge(parent, child);
    edge(child, parent);
  }
  for (const { referenced, referencing } of snapshot.cascades) edge(referenced, referencing);
  const queue = snapshot.relations
    .filter((r) => r.grants.some((g) => WRITES.has(g.privilege)))
    .map((r) => `${r.schema}.${r.name}`);
  const seen = new Set(queue);
  while (queue.length > 0) {
    for (const next of edges.get(queue.pop()!) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

function privilegeContractProblems(
  snapshot: CatalogSnapshot,
  ids: ReadonlyMap<string, RelationRow>,
  contract: PrivilegeContract,
): string[] {
  const out: string[] = [];
  for (const [id, r] of ids) {
    for (const g of r.grants) {
      const allowed = contract[g.role]?.[id];
      const subject = g.column === null ? id : `${id}.${g.column}`;
      if (g.column === null && !allowed?.table?.includes(g.privilege as never)) {
        out.push(`privilege-${g.role}-${g.privilege}: ${id}`);
      }
      const columns = allowed?.columns?.[g.privilege as keyof typeof allowed.columns];
      if (g.column !== null && !columns?.includes(g.column)) {
        out.push(`column-privilege-${g.role}-${g.privilege}: ${subject}`);
      }
      if (g.grantable) out.push(`grant-option-${g.role}-${g.privilege}: ${subject}`);
    }
  }
  // Exact: a listed privilege that is gone fails too, so the contract cannot go stale.
  const present = new Set(snapshot.roles.map((r) => r.name));
  for (const [role, tables] of Object.entries(contract)) {
    if (!present.has(role)) continue;
    for (const [id, c] of Object.entries(tables)) {
      const held = (privilege: string, column: string | null) =>
        ids
          .get(id)
          ?.grants.some(
            (g) => g.role === role && g.privilege === privilege && g.column === column,
          ) === true;
      for (const p of c.table ?? []) {
        if (!held(p, null)) out.push(`missing-privilege-${role}-${p}: ${id}`);
      }
      for (const [p, columns] of Object.entries(c.columns ?? {})) {
        for (const column of columns ?? []) {
          if (!held(p, column) && !held(p, null)) {
            out.push(`missing-column-privilege-${role}-${p}: ${id}.${column}`);
          }
        }
      }
    }
  }
  return out;
}

/** Every safety violation in the snapshot, sorted and unique; empty means safe. */
export function validateCatalog(
  snapshot: CatalogSnapshot,
  options: ValidateOptions = {},
): string[] {
  const lists: Lists = { exempt: {}, globals: {}, definers: {}, policies: {}, ...options.lists };
  const { exempt, globals, definers } = lists;
  const accepted = options.accepted ?? new Set<string>();
  const isTenant = (e: string | null) => e !== null && (accepted.has(e) || matchesShape(e));
  const out = listProblems(lists, options.contract);

  if (options.connectedAs !== undefined && snapshot.currentUser !== options.connectedAs) {
    out.push(`not-connected-as-${options.connectedAs}: ${snapshot.currentUser}`);
  }
  const roles = new Map(snapshot.roles.map((r) => [r.name, r]));
  for (const { name, required } of RUNTIME_ROLES) {
    const role = roles.get(name);
    if (role) out.push(...roleProblems(role));
    else if (required) out.push(`role-missing: ${name}`);
  }

  // A tenant default would make a query without withTenant silently succeed (invariant 1).
  out.push(...snapshot.tenantSettings.map((s) => `tenant-setting: ${s}`));
  // Any other source (ALTER SYSTEM, postgresql.conf, a connection option) shows in the session.
  if (snapshot.sessionTenantId) out.push('tenant-setting: current session');
  out.push(...snapshot.functionTenantSettings.map((f) => `function-tenant-setting: ${f}`));
  // Default privileges: only the owner's own (the owner-only function EXECUTE of 010-roles.sh).
  for (const d of snapshot.defaultAcls) {
    if (d.grantee !== d.role) {
      out.push(`default-acl: ${d.role} ${d.schema ?? '*'} ${d.type} ${d.grantee}-${d.privilege}`);
    }
  }
  const sequences = options.sequences ?? {};
  for (const s of snapshot.sequences) {
    for (const g of s.grants.filter((g) => !sequences[s.id]?.includes(g))) {
      out.push(`sequence-privilege-${g}: ${s.id}`);
    }
  }
  const held = new Map(snapshot.sequences.map((s) => [s.id, s.grants]));
  for (const [id, allowed] of Object.entries(sequences)) {
    const grants = held.get(id);
    if (!grants) out.push(`stale-sequence-contract: ${id}`);
    else
      for (const g of allowed.filter((g) => !grants.includes(g))) {
        out.push(`missing-sequence-privilege-${g}: ${id}`);
      }
  }

  const reached = reachedByWrites(snapshot);
  const reachable = snapshot.definerFunctions.filter(
    (f) => f.executableBy.length > 0 || f.triggerOn.some((t) => reached.has(t)),
  );
  const signatures = new Set(reachable.map((f) => f.signature));
  for (const f of reachable) {
    if (!Object.hasOwn(definers, f.signature))
      out.push(`unlisted-security-definer: ${f.signature}`);
    if (f.ownerElevated) out.push(`security-definer-elevated-owner: ${f.signature}`);
  }
  for (const key of Object.keys(definers)) {
    if (!signatures.has(key)) out.push(`stale-definer-function: ${key}`);
  }

  const ids = new Map(snapshot.relations.map((r) => [`${r.schema}.${r.name}`, r]));
  const seenPolicies = new Set<string>();
  const runtimeAccess = (r: RelationRow) => r.grants.length > 0;
  for (const key of Object.keys(exempt)) {
    const r = ids.get(key);
    if (!r?.hasTenantId || VIEW_KINDS.has(r.kind)) out.push(`stale-exemption: ${key}`);
    else if (r.rls && r.force) out.push(`unneeded-exemption: ${key}`);
  }
  for (const key of Object.keys(globals)) {
    const r = ids.get(key);
    if (r?.hasTenantId !== false) out.push(`stale-global-table: ${key}`);
    else if (!runtimeAccess(r)) out.push(`unused-global-table: ${key}`);
  }
  if (options.contract) out.push(...privilegeContractProblems(snapshot, ids, options.contract));

  for (const [id, r] of ids) {
    const access = runtimeAccess(r);
    for (const g of r.grants.filter((g) => FORBIDDEN_PRIVILEGES.has(g.privilege))) {
      out.push(`forbidden-privilege-${g.role}-${g.privilege}: ${id}`);
    }
    // Before any exemption: the column must hold a tenant, on tables, partitions and foreign tables.
    if (r.hasTenantId && !VIEW_KINDS.has(r.kind)) {
      if (r.tenantIdType !== 'uuid') out.push(`tenant-id-not-uuid: ${id}`);
      if (!r.tenantIdNotNull) out.push(`tenant-id-nullable: ${id}`);
      if (r.kind === 'f') out.push(`foreign-table-with-tenant-id: ${id}`);
    }
    if (access && !r.hasTenantId && !Object.hasOwn(globals, id)) out.push(`unlisted-global: ${id}`);
    // A view runs with its owner's rights unless security_invoker: the owner (table owner) is not
    // subject to non-FORCE RLS, and a matview is a copy that has no RLS at all.
    if (access && r.kind === 'v' && !r.securityInvoker)
      out.push(`view-not-security-invoker: ${id}`);
    if (access && r.kind === 'm' && r.hasTenantId) out.push(`matview-with-tenant-data: ${id}`);
    if (r.hasTenantId && Object.hasOwn(exempt, id)) {
      // Only a table-level privilege the contract lists for spa_platform on this table (S1-03);
      // never spa_app, spa_relay, PUBLIC, another grantee or a column grant.
      const listed = (g: GrantRow) =>
        g.role === PLATFORM_ROLE &&
        g.column === null &&
        options.contract?.[g.role]?.[id]?.table?.includes(g.privilege as never);
      for (const g of r.grants.filter((g) => !listed(g))) {
        out.push(`exempt-table-privilege-${g.role}-${g.privilege}: ${id}`);
      }
      for (const p of r.publicPrivileges) out.push(`exempt-table-privilege-PUBLIC-${p}: ${id}`);
      for (const grant of r.otherGrants) out.push(`exempt-table-privilege-${grant}: ${id}`);
    }
    if (!r.hasTenantId || VIEW_KINDS.has(r.kind) || Object.hasOwn(exempt, id)) continue;

    if (!r.rls) out.push(`rls-disabled: ${id}`);
    if (!r.force) out.push(`rls-not-forced: ${id}`);
    // Permissive policies are OR-ed: one with any expression other than the tenant predicate opens
    // the table to the runtime roles it applies to, unless it is a reviewed POLICY_EXCEPTIONS entry.
    // ALL and UPDATE policies must state both expressions: a missing WITH CHECK silently reuses
    // USING, which is easy to widen by accident.
    const permissive = r.policies.filter((p) => p.permissive && p.appliesTo.length > 0);
    const reviewed = (p: PolicyRow) => Object.hasOwn(lists.policies, `${id}.${p.name}`);
    for (const p of permissive) {
      seenPolicies.add(`${id}.${p.name}`);
      if (!reviewed(p) && [p.using, p.check].some((e) => e !== null && !isTenant(e))) {
        out.push(`non-tenant-permissive-policy: ${id}.${p.name}`);
      }
      if ((p.cmd === '*' || p.cmd === 'w') && (p.using === null || p.check === null)) {
        out.push(`policy-not-explicit: ${id}.${p.name}`);
      }
    }
    // spa_app needs a tenant policy on every tenant table; then no-policy says it all for it.
    const noAppPolicy = !permissive.some((p) => p.appliesTo.includes(APP_ROLE));
    if (noAppPolicy) out.push(`no-policy: ${id}`);
    const covers = (p: PolicyRow, command: Command): boolean =>
      POLICY_COMMANDS[p.cmd].includes(command) &&
      (reviewed(p) ||
        ((command === 'INSERT' || isTenant(p.using)) &&
          (command === 'SELECT' || command === 'DELETE' || isTenant(p.check))));
    // Commands a role has no privilege for are denied before RLS and need no policy.
    for (const { name: role } of RUNTIME_ROLES) {
      const held = privilegesOf(r, role);
      if (role === APP_ROLE && noAppPolicy) continue;
      const mine = permissive.filter((p) => p.appliesTo.includes(role));
      for (const command of COMMANDS) {
        if (held.includes(command) && !mine.some((p) => covers(p, command))) {
          out.push(`no-tenant-policy-${role}-${command}: ${id}`);
        }
      }
    }
  }
  for (const key of Object.keys(lists.policies).filter((k) => !seenPolicies.has(k))) {
    out.push(`stale-policy-exception: ${key}`);
  }
  return [...new Set(out)].sort();
}
