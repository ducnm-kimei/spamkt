// S1-22d (brief §14 gate): isolation between the tenant surface and the Super Admin surface,
// GENERATED from the routes the real app mounts (route metadata), over HTTP, plus the database
// side (the role spa_platform cannot reach business data). For every mounted route:
//   - a tenant route on PLATFORM_HOST is 404 before any lookup (probes excepted), with or without
//     a tenant token;
//   - a platform route (/platform/*) on a tenant host is 404, whatever token it carries;
//   - a protected platform route refuses no token, a rubbish token, a TENANT token and a platform
//     token whose session was revoked (401);
//   - a PLATFORM token on any protected tenant route of a tenant host is 401.
// Database: spa_platform holds privileges only on the documented tables and never on a table with
// tenant data (CLAUDE.md invariant 1, exception 3). Real server, Compose Postgres/Redis.
import { createHash, randomBytes } from 'node:crypto';
import { BRAND_ICON_NAMES } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { platformAdmins } from '../../src/db/schema/index.js';
import { signPlatformAccessToken } from '../../src/modules/platform/auth/platform-token.service.js';
import {
  createPlatformSession,
  revokePlatformSession,
} from '../../src/modules/platform/auth/sessions.repository.js';
import { closeDatabase, withPlatform, withPlatformTenant } from '../../src/platform/db/index.js';
import {
  actorToken,
  callRoute,
  discover,
  isTenantRow,
  type Row,
} from '../support/permission-driver.js';
import { send } from '../support/http.js';
import { ROUTE_SPECS } from '../support/permission-specs.js';
import { buildWorld, type World } from '../support/permission-world.js';
import { bindHost, config, type Server, startServer } from '../support/session-http.js';

const server: Server = await startServer();
const all = discover(server.app);
const tenantRows = all.filter(isTenantRow);
const platformRows = all.filter((r) => !isTenantRow(r));
const protectedPlatform = platformRows.filter((r) => r.access === 'platform');
const guarded = tenantRows.filter((r) => r.access !== 'public' && r.route in ROUTE_SPECS);
const PROBES = new Set(['GET /healthz', 'GET /readyz']);
// Sole tenant-optional routes: they serve the default brand on the platform host (S23-02,
// platform/tenant/tenant.ts). Exactly these two, no wildcard.
const BRAND_ROUTES = new Set(['GET /brand/info', 'GET /brand/icon/:name']);
const PLATFORM = config.platformHost!;
const platformAuth = config.platformAuth!;

let world: World;
let live = '';
let revoked = '';
let tenantToken = '';
const ledger: Record<string, unknown>[] = [];

async function platformSession(): Promise<{ token: string; sid: string }> {
  const adminId = uuidv7();
  const times = await withPlatform(async (tx) => {
    await tx.insert(platformAdmins).values({
      id: adminId,
      email: `iso-${adminId}@example.vn`,
      fullName: 'Quan tri',
      passwordHash: '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA',
      totpSecretEnc: randomBytes(52),
    });
    return createPlatformSession(
      tx,
      { adminId, refreshTokenDigest: createHash('sha256').update(randomBytes(32)).digest() },
      { idleSeconds: 3600, absoluteSeconds: 8 * 3600 },
    );
  });
  const subject = { sub: adminId, sid: times!.sessionId };
  return { token: await signPlatformAccessToken(platformAuth, subject), sid: times!.sessionId };
}

const ask = (row: Row, host: string, token: string | undefined) =>
  callRoute(server, row, host, token, undefined, row.verb === 'GET' ? undefined : {});

beforeAll(async () => {
  world = await buildWorld(bindHost);
  live = (await platformSession()).token;
  const dead = await platformSession();
  revoked = dead.token;
  await withPlatform((tx) => revokePlatformSession(tx, dead.sid, 'self'));
  tenantToken = await actorToken(world.a, world.actors[0]!);
}, 120_000);

afterAll(async () => {
  await server.app.close();
  await closeDatabase();
});

describe('route coverage of the host isolation suite', () => {
  it('sees both surfaces', () => {
    expect(guarded.length).toBeGreaterThan(30);
    expect(platformRows.length).toBeGreaterThanOrEqual(3);
    expect(protectedPlatform.length).toBeGreaterThanOrEqual(1);
    expect(platformRows.every((r) => r.r.path.startsWith('/platform/'))).toBe(true);
    expect(tenantRows.some((r) => r.r.path.startsWith('/platform'))).toBe(false);
  });
});

describe('tenant routes are not served on the platform host', () => {
  it.each(tenantRows.filter((r) => !BRAND_ROUTES.has(r.route)))('$route', async (row) => {
    const bad: string[] = [];
    for (const [name, token] of [
      ['no token', undefined],
      ['tenant token', tenantToken],
      ['platform token', live],
    ] as const) {
      const out = await ask(row, PLATFORM, token);
      ledger.push({ route: row.route, case: `platform host, ${name}`, status: out.status });
      if (PROBES.has(row.route)) {
        if (out.status === 404) bad.push(`${row.route} (${name}): probe refused`);
      } else if (out.status !== 404) {
        bad.push(`${row.route} (${name}): ${out.status} ${out.code} on the platform host`);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe('the two brand routes serve the default brand on the platform host, nothing else does', () => {
  const tokens = (): (readonly [string, string | undefined])[] => [
    ['no token', undefined],
    ['tenant token', tenantToken],
    ['platform token', live],
  ];
  const get = (path: string, token: string | undefined) =>
    send(server.port, 'GET', `${PLATFORM}:${server.port}`, path, {
      lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
    });

  it('covers exactly the two brand routes', () => {
    expect(
      tenantRows
        .filter((r) => BRAND_ROUTES.has(r.route))
        .map((r) => r.route)
        .sort(),
    ).toEqual(['GET /brand/icon/:name', 'GET /brand/info']);
  });

  it('GET /brand/info is the default brand whatever the token', async () => {
    for (const [name, token] of tokens()) {
      const out = await get('/brand/info', token);
      ledger.push({ route: 'GET /brand/info', case: `platform host, ${name}`, status: out.status });
      expect(`${name} ${out.status}`).toBe(`${name} 200`);
      expect(JSON.parse(out.text)).toEqual({ name: null, brandColor: null, iconVersion: null });
      expect(out.headers['set-cookie']).toBeUndefined();
    }
  });

  it('GET /brand/icon/:name serves the neutral png for every valid name', async () => {
    for (const icon of BRAND_ICON_NAMES) {
      for (const [name, token] of tokens()) {
        const out = await get(`/brand/icon/${icon}`, token);
        ledger.push({
          route: `GET /brand/icon/${icon}`,
          case: `platform host, ${name}`,
          status: out.status,
        });
        expect(`${icon} ${name} ${out.status}`).toBe(`${icon} ${name} 200`);
        expect(String(out.headers['content-type'])).toMatch(/^image\/png/);
        expect(out.headers['set-cookie']).toBeUndefined();
      }
    }
  });

  it('an unknown icon name is still refused', async () => {
    for (const [name, token] of tokens()) {
      const out = await get('/brand/icon/not-an-icon', token);
      ledger.push({
        route: 'GET /brand/icon/not-an-icon',
        case: `platform host, ${name}`,
        status: out.status,
      });
      expect(`${name} ${out.status}`).toBe(`${name} 404`);
    }
  });

  it('control: another public tenant route is still 404 on the platform host', async () => {
    const row = tenantRows.find((r) => r.route === 'GET /portal/public/home')!;
    for (const [name, token] of tokens()) {
      const out = await ask(row, PLATFORM, token);
      expect(`${name} ${out.status}`).toBe(`${name} 404`);
    }
  });
});

describe('platform routes are not served on a tenant host', () => {
  it.each(platformRows)('$route', async (row) => {
    const bad: string[] = [];
    for (const [name, token] of [
      ['no token', undefined],
      ['tenant token', tenantToken],
      ['platform token', live],
    ] as const) {
      const out = await ask(row, world.a.host, token);
      ledger.push({ route: row.route, case: `tenant host, ${name}`, status: out.status });
      if (out.status !== 404) bad.push(`${row.route} (${name}): ${out.status} ${out.code}`);
    }
    expect(bad).toEqual([]);
  });
});

describe('the platform surface refuses every credential that is not a live platform token', () => {
  it.each(protectedPlatform)('$route', async (row) => {
    const bad: string[] = [];
    for (const [name, token] of [
      ['no token', undefined],
      ['rubbish token', 'not.a.jwt'],
      ['tenant token', tenantToken],
      ['revoked platform session', revoked],
    ] as const) {
      const out = await ask(row, PLATFORM, token);
      ledger.push({ route: row.route, case: `platform host, ${name}`, status: out.status });
      if (out.status !== 401) bad.push(`${row.route} (${name}): ${out.status} ${out.code}`);
    }
    expect(bad).toEqual([]);
  });
});

describe('positive control: the refusals above are not vacuous', () => {
  it('a live platform token is served on the platform host', async () => {
    const row = protectedPlatform.find((r) => r.route === 'POST /platform/auth/logout')!;
    const own = await platformSession();
    const out = await ask(row, PLATFORM, own.token);
    expect(out.status).toBeLessThan(300);
    // ...and the same token is refused once its session is revoked (logout revoked it).
    expect((await ask(row, PLATFORM, own.token)).status).toBe(401);
  });
});

describe('a platform token opens nothing on the tenant surface', () => {
  it.each(guarded)('$route', async (row) => {
    const out = await ask(row, world.a.host, live);
    ledger.push({ route: row.route, case: 'platform token on tenant host', status: out.status });
    expect(`${row.route} ${out.status}`).toBe(`${row.route} 401`);
  });
});

describe('spa_platform reaches no business data', () => {
  /** What the documented design grants (CLAUDE.md invariant 1, exception 3; erd.md §2). */
  const ALLOWED = {
    SELECT: ['subscriptions', 'tenant_domains', 'tenants'],
    INSERT: [], // tenants, subscriptions, tenant_domains: no direct write since 0027 / 0029 / 0030
    UPDATE: [],
    DELETE: [],
  };

  async function held(privilege: string): Promise<string[]> {
    return withPlatform(async (tx) => {
      const r = await tx.execute(sql`
        SELECT c.relname AS name FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
        WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
                      AND a.attname = 'tenant_id' AND NOT a.attisdropped)
          AND (has_table_privilege('spa_platform', c.oid, ${privilege})
                       OR (${privilege} <> 'DELETE'
                           AND has_any_column_privilege('spa_platform', c.oid, ${privilege})))
        ORDER BY 1`);
      return (r.rows as { name: string }[]).map((x) => x.name);
    });
  }

  it.each(Object.keys(ALLOWED) as (keyof typeof ALLOWED)[])(
    '%s on a table with tenant_id is limited to the documented list',
    async (privilege) => {
      expect(await held(privilege)).toEqual(ALLOWED[privilege]);
    },
  );

  const codeOfFailure = (error: unknown): string => {
    for (let e = error as { code?: string; cause?: unknown } | undefined; e;)
      if (e.code !== undefined) return e.code;
      else e = e.cause as typeof e;
    return 'error';
  };

  it('a read of staff, session or audit data is refused, with or without a tenant context', async () => {
    for (const table of ['users', 'user_credentials', 'roles', 'user_sessions', 'audit_logs']) {
      const query = () => sql.raw(`SELECT 1 FROM ${table} LIMIT 1`);
      const bare = await withPlatform((tx) => tx.execute(query())).then(
        () => 'readable',
        codeOfFailure,
      );
      // No tenant context: the closed RLS failure (42704) or the privilege check (42501).
      expect(['42501', '42704']).toContain(bare);
      // Even inside tenant A's context the role has no privilege on the table.
      const inTenant = await withPlatformTenant(world.a.tenantId, (tx) => tx.execute(query())).then(
        () => 'readable',
        codeOfFailure,
      );
      expect(`${table}: ${inTenant}`).toBe(`${table}: 42501`);
    }
  });

  it('the platform role does not own tables, bypass RLS or hold superuser', async () => {
    const rows = await withPlatform(async (tx) => {
      const r = await tx.execute(sql`
        SELECT rolsuper, rolbypassrls,
               (SELECT count(*) FROM pg_class WHERE relowner = r.oid)::int AS owned
        FROM pg_roles r WHERE rolname = 'spa_platform'`);
      return r.rows as { rolsuper: boolean; rolbypassrls: boolean; owned: number }[];
    });
    expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false, owned: 0 }]);
  });
});
