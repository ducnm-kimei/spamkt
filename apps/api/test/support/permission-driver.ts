// S1-22 shared driver of the permission suites: route discovery from the metadata of the app a test
// serves, one HTTP call to a route against a target, and fresh targets for a route's `kind`.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../../src/modules/push/push-subscriptions.repository.js';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { v7 as uuidv7 } from 'uuid';
import { routeDeclarationOf } from '../../src/platform/security/route-access.js';
import { send } from './http.js';
import {
  addBranch,
  addChannelAccount,
  addConversation,
  addCustomer,
  addFailedMessage,
  addRole,
  addSegment,
  addStaff,
  type Actor,
  type Loc,
  type TenantWorld,
} from './permission-world.js';
import { ROUTE_SPECS, type RouteSpec, type TargetRef } from './permission-specs.js';
import { type ControllerRoute, mountedRoutes } from './routes.js';
import { codeOf, openSession, type Server } from './session-http.js';

const reflector = new Reflector();

export interface Row {
  readonly verb: string;
  readonly route: string;
  readonly access: string;
  readonly permission?: string;
  readonly httpCode: number;
  readonly r: ControllerRoute;
}

export interface Out {
  status: number;
  code: string;
  text: string;
}

/** Every route the served app mounts, with its declared access read from the metadata. */
export function discover(app: Server['app']): Row[] {
  return mountedRoutes(app).routes.map((r) => {
    const d = routeDeclarationOf(reflector, [r.handler, r.controller]);
    const access = d === undefined ? 'undeclared' : typeof d === 'string' ? d : d.mode;
    const fallback = r.verb === 'POST' ? 201 : 200;
    const code = Reflect.getMetadata(HTTP_CODE_METADATA, r.handler) as number | undefined;
    return {
      verb: r.verb,
      route: r.route,
      access,
      permission: typeof d === 'object' ? d.permission : undefined,
      httpCode: code ?? fallback,
      r,
    };
  });
}

/** The tenant surface: everything but the Super Admin surface. */
export const isTenantRow = (r: Pick<Row, 'access'>) =>
  r.access !== 'platform' && r.access !== 'platform-entry';

/** One call to `row` on `host` (a tenant world's host) with an optional bearer token. */
export async function callRoute(
  server: Server,
  row: Row,
  host: string,
  token: string | undefined,
  target: TargetRef | undefined,
  body: unknown,
): Promise<Out> {
  const path = row.r.path
    .replace(':sessionId', target?.sessionId ?? uuidv7())
    .replace(':id', target?.id ?? uuidv7())
    .replace(':row', '2');
  const resolvedBody = await body;
  const request = ROUTE_SPECS[row.route]?.request?.();
  const contentType = request?.contentType ?? 'application/json';
  const payload =
    resolvedBody === undefined || resolvedBody === null
      ? null
      : contentType === 'application/json'
        ? JSON.stringify(resolvedBody)
        : Buffer.isBuffer(resolvedBody)
          ? resolvedBody
          : String(resolvedBody);
  const reply = await send(server.port, row.verb, `${host}:${server.port}`, path, {
    body: payload,
    headers: {
      ...(request?.contentType === undefined ? {} : { 'content-type': request.contentType }),
      ...request?.headers,
    },
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
  return {
    status: reply.status,
    code: reply.status >= 400 ? codeOf(reply).slice(4) : '',
    text: reply.text,
  };
}

export const actorToken = async (tenant: TenantWorld, actor: Actor) =>
  (await openSession(tenant.tenantId, actor.userId)).token;

/** A fresh target of `kind` in `tenant` for `actor` at `loc`. */
export async function makeTarget(
  spec: RouteSpec,
  tenant: TenantWorld,
  actor: Actor,
  loc: Loc,
  foreignSession = false,
): Promise<TargetRef | undefined> {
  switch (spec.kind) {
    case 'none':
      return undefined;
    case 'user':
      return { id: await addStaff(tenant, [{ loc, role: 'sale' }], spec.targetStatus), loc };
    case 'userSession': {
      const id = await addStaff(tenant, [{ loc, role: 'sale' }]);
      return { id, sessionId: (await openSession(tenant.tenantId, id)).sid, loc };
    }
    case 'branch':
      if (spec.fresh) return { id: await addBranch(tenant), loc: 'chain' };
      return { id: loc === 'q3' ? tenant.q3 : tenant.q1, loc };
    case 'channelAccount':
      return { id: await addChannelAccount(tenant), loc: 'chain' };
    case 'conversation':
      return { id: await addConversation(tenant), loc: 'chain' };
    case 'message':
      return { id: await addFailedMessage(tenant), loc: 'chain' };
    case 'customer':
      return { id: await addCustomer(tenant), loc: 'chain' };
    case 'segment':
      return { id: await addSegment(tenant), loc: 'chain' };
    case 'role':
      return { id: await addRole(tenant), loc: 'chain' };
    case 'pushSubscription': {
      const owner = foreignSession
        ? await addStaff(tenant, [{ loc: 'chain', role: 'sale' }])
        : actor.userId;
      const session = await openSession(tenant.tenantId, owner);
      const id = uuidv7();
      await withTenant(tenant.tenantId, (tx) =>
        insertSubscription(tx, {
          id,
          userId: owner,
          sessionId: session.sid,
          platform: 'other',
          deviceLabel: null,
          endpointEnc: Buffer.alloc(40, 1),
          p256dhEnc: Buffer.alloc(40, 2),
          authEnc: Buffer.alloc(40, 3),
          keyVersion: 1,
          endpointBidx: randomBytes(32),
        }),
      );
      return { id, loc: 'chain' };
    }
    case 'mySession': {
      const owner = foreignSession
        ? await addStaff(tenant, [{ loc: 'chain', role: 'sale' }])
        : actor.userId;
      return { id: (await openSession(tenant.tenantId, owner)).sid, loc: 'chain' };
    }
  }
}
