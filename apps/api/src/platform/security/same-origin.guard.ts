// Same-origin and JSON policy of every state-changing request (S1-02, #147; CLAUDE.md invariant 2:
// a request check, never a substitute for authentication or scoped permissions). createApp
// registers SameOriginGuard globally, in every NODE_ENV and tenancy mode: every method but GET,
// HEAD and OPTIONS must come from a page of this very origin (exactly one Origin, its scheme the
// request's and its host and port those of the one Host, names compared as tenant resolution
// normalizes them; Sec-Fetch-Site, when sent, 'same-origin': its absence never waives Origin) and
// declare Content-Type application/json. Refusals are problem+json: 403 FORBIDDEN first, then 415
// UNSUPPORTED_MEDIA_TYPE; no handler runs. A guard runs after TenantMiddleware (unknown Host: its
// 404, lookup failure: its 503) and after Express' JSON parser (malformed JSON: its 400).
// @SameOriginExempt() opts a controller or route out explicitly (the probes). It is this policy's
// own metadata: it grants no tenant-free routing (TenantMiddleware decides that from the method
// and path) and no authentication exemption.
import {
  type CanActivate,
  type CustomDecorator,
  type ExecutionContext,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { API_ERROR_CODES } from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../errors/problem.filter.js';
import { normalizeHost } from '../tenant/host.js';

/** Methods that change nothing: no origin or media type check. */
export const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

const SAME_ORIGIN_EXEMPT = Symbol('SAME_ORIGIN_EXEMPT');

/** Explicit opt-out of the same-origin/JSON policy for a controller or route (probes only). */
export const SameOriginExempt = (): CustomDecorator<symbol> =>
  SetMetadata(SAME_ORIGIN_EXEMPT, true);

/** The one value of a header, from headersDistinct (headers.host keeps only the first Host and
 * Node joins repeated Origin values): absent or repeated is undefined. */
function only(req: Pick<Request, 'headersDistinct'>, name: string): string | undefined {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

/** Host name as tenant resolution sees it (normalizeHost: case, trailing dot, IDN), or undefined. */
const hostName = (host: string) => normalizeHost(host, [host]);

/** True when the browser says the request comes from a page of this very origin: the scheme the
 * request used (req.protocol; no trust proxy is configured, so the connection's own), the port
 * and the normalized host name of the one Host header. */
export function isSameOrigin(req: Pick<Request, 'headersDistinct' | 'protocol'>): boolean {
  const sites = req.headersDistinct['sec-fetch-site'];
  if (sites !== undefined && (sites.length !== 1 || sites[0] !== 'same-origin')) return false;
  const origin = only(req, 'origin');
  const host = only(req, 'host');
  if (origin === undefined || host === undefined) return false;
  try {
    const url = new URL(origin);
    const expected = new URL(`${req.protocol}://${host}`); // default ports elided on both sides
    const name = hostName(host);
    return (
      url.protocol === expected.protocol &&
      url.port === expected.port &&
      name !== undefined &&
      hostName(url.host) === name
    );
  } catch {
    return false; // includes Origin: null (sandboxed frame, file:, opaque redirect)
  }
}

/** The declared media type, without parameters: an empty JSON POST is the endpoint's 400, not 415
 * (req.is() answers null for a request without a body). */
const mediaType = (req: Pick<Request, 'headers'>) =>
  req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();

/** Throws 403 FORBIDDEN unless same-origin, then 415 UNSUPPORTED_MEDIA_TYPE unless JSON. */
export function assertSameOriginJson(
  req: Pick<Request, 'headers' | 'headersDistinct' | 'protocol'>,
): void {
  if (!isSameOrigin(req)) throw new AppException(403, API_ERROR_CODES.FORBIDDEN);
  if (mediaType(req) !== 'application/json') {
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
    if (exempt !== true) assertSameOriginJson(req);
    return true;
  }
}
