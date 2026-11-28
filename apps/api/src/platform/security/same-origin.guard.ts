// Same-origin and JSON policy of every state-changing request (S1-02, #147; CLAUDE.md invariant 2:
// a request check, never a substitute for authentication or scoped permissions). createApp
// registers SameOriginGuard globally, in every NODE_ENV and tenancy mode: every method but GET,
// HEAD and OPTIONS must come from a page of this very origin (exactly one Origin, its scheme the
// request's and its host and port those of the one Host, both as the URL parser serializes them;
// Sec-Fetch-Site, when sent, 'same-origin': its absence never waives Origin) and, when it carries a
// body, declare Content-Type application/json. Refusals are problem+json: 403 FORBIDDEN first, then
// 415 UNSUPPORTED_MEDIA_TYPE; no handler runs. The scheme is req.protocol: the connection's own, or
// X-Forwarded-Proto from a proxy TRUST_PROXY names (createApp sets Express 'trust proxy'). A guard runs after TenantMiddleware (unknown Host: its
// 404, lookup failure: its 503) and after Express' JSON parser (malformed JSON: its 400).
// @SameOriginExempt() opts a controller or route out explicitly; no production route uses it yet (a
// test keeps an allowlist). It is this policy's own metadata: it grants no tenant-free routing
// (TenantMiddleware decides that from the method and path) and no authentication exemption.
// @SameOriginBodyType(type) (S7-14c: the raw .xlsx upload of POST /customers/imports) only adds an
// accepted body media type besides application/json; the same-origin check still applies.
import {
  applyDecorators,
  type CanActivate,
  type ExecutionContext,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiExtension } from '@nestjs/swagger';
import { API_ERROR_CODES } from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../errors/problem.filter.js';

/** Methods that change nothing: no origin or media type check. */
export const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

const SAME_ORIGIN_EXEMPT = Symbol('SAME_ORIGIN_EXEMPT');

/** OpenAPI extension marking exempt operations: the document then omits the policy's 403/415. */
export const SAME_ORIGIN_EXEMPT_EXTENSION = 'x-same-origin-exempt';

/** Explicit opt-out of the same-origin/JSON policy for a controller or route. */
export const SameOriginExempt = (): MethodDecorator & ClassDecorator =>
  applyDecorators(
    SetMetadata(SAME_ORIGIN_EXEMPT, true),
    ApiExtension(SAME_ORIGIN_EXEMPT_EXTENSION, true),
  );

const BODY_MEDIA_TYPES = Symbol('BODY_MEDIA_TYPES');

/** Accepts these body media types on a route besides application/json; origin still checked. */
export const SameOriginBodyType = (...types: string[]): MethodDecorator =>
  SetMetadata(
    BODY_MEDIA_TYPES,
    types.map((type) => type.toLowerCase()),
  );

/** The one value of a header, from headersDistinct (headers.host keeps only the first Host and
 * Node joins repeated Origin values): absent or repeated is undefined. */
function only(req: Pick<Request, 'headersDistinct'>, name: string): string | undefined {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

/** `scheme://host` as the URL parser serializes it (case, IDN, IPv6, default port elided), one
 * trailing dot of the name dropped as tenant resolution does; throws unless it is one (no path,
 * credentials, query or fragment). IP
 * literals, localhost and one-label names are accepted (single_tenant may be opened by them;
 * multi_tenant only gets here with a Host tenant resolution has accepted). */
function originOf(url: URL): string {
  const name = url.hostname.endsWith('.') ? url.hostname.slice(0, -1) : url.hostname;
  const extra = url.username + url.password + url.search + url.hash;
  if (name === '' || extra !== '' || url.pathname !== '/') throw new TypeError('not an origin');
  return `${url.protocol}//${name}:${url.port}`;
}

/** True when the browser says the request comes from a page of this very origin: the scheme the
 * request used (req.protocol), and the host name and port of the one Host header. */
export function isSameOrigin(req: Pick<Request, 'headersDistinct' | 'protocol'>): boolean {
  const sites = req.headersDistinct['sec-fetch-site'];
  if (sites !== undefined && (sites.length !== 1 || sites[0] !== 'same-origin')) return false;
  const origin = only(req, 'origin');
  const host = only(req, 'host');
  if (origin === undefined || host === undefined) return false;
  try {
    return originOf(new URL(origin)) === originOf(new URL(`${req.protocol}://${host}`));
  } catch {
    return false; // includes Origin: null (sandboxed frame, file:, opaque redirect)
  }
}

/** The declared media type, without parameters. */
const mediaType = (req: Pick<Request, 'headers'>) =>
  req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();

/** True when the request carries a body: a non-zero Content-Length or any Transfer-Encoding. A
 * body-less DELETE or POST (logout) needs no media type; an empty JSON body is the endpoint's 400. */
const hasBody = (req: Pick<Request, 'headers'>) =>
  req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0;

/** Throws 403 FORBIDDEN unless same-origin, then 415 UNSUPPORTED_MEDIA_TYPE unless a body is
 * declared application/json (or one of the route's `accepted` media types). */
export function assertSameOriginJson(
  req: Pick<Request, 'headers' | 'headersDistinct' | 'protocol'>,
  accepted: readonly string[] = [],
): void {
  if (!isSameOrigin(req)) throw new AppException(403, API_ERROR_CODES.FORBIDDEN);
  const type = mediaType(req);
  if (hasBody(req) && type !== 'application/json' && !accepted.includes(type ?? '')) {
    throw new AppException(415, API_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE);
  }
}

/** Global guard: the policy on every unsafe method of every route not explicitly exempt. */
@Injectable()
export class SameOriginGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const req = context.switchToHttp().getRequest<Request>();
    if (SAFE_METHODS.has(req.method)) return true;
    const exempt = this.reflector.getAllAndOverride<boolean | undefined>(SAME_ORIGIN_EXEMPT, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (exempt === true) return true;
    const accepted = this.reflector.get<string[] | undefined>(
      BODY_MEDIA_TYPES,
      context.getHandler(),
    );
    assertSameOriginJson(req, accepted);
    return true;
  }
}
