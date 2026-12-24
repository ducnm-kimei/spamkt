// Every API error is an RFC 9457 problem (definition-of-done §4) with a stable `code`: a business
// code from the app's own AppException (`new AppException(409, 'SLOT_TAKEN', detail)`) or one from
// the status. `detail` only accompanies such a code on a 4xx; framework messages, stacks, SQL, 5xx
// messages and any other error's code/detail/body are never sent. Unknown errors are 500
// INTERNAL_ERROR, logged server side (type and code).
// Tenant resolution (S0-09b, #104): a directory lookup failure (HOST_LOOKUP_FAILED: database or
// deadline) and too many pending lookups (HOST_LOOKUP_BUSY) are a 503 with Retry-After, not logged
// per request (the directory warns, rate-limited; the access line is a warn). HOST_INVALID stays a
// logged 500: the tenant resolver answers a malformed Host itself (404 TENANT_NOT_FOUND) before any
// lookup, so reaching lookupTenantByHost with a non-canonical name is a server bug.
import { STATUS_CODES } from 'node:http';
import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { DbAccessError } from '../db/index.js';
import {
  destroyResponse,
  markExpectedUnavailable,
  requestIdOf,
  routeOf,
} from '../logger/http-logging.js';
import { type AppLogger, LOG, UNMATCHED_ROUTE } from '@spamkt/logger';
// The wire contract lives in @spamkt/shared (problemSchema, which apps/web parses).
import {
  ERROR_CODE_PATTERN,
  errorCodeForStatus,
  PROBLEM_CONTENT_TYPE,
  PROBLEM_DETAIL_MAX,
  STOCK_LINES_MAX,
  orderShortageDetailsSchema,
  type OrderShortageDetails,
  type Problem,
  shiftOverlapDetailsSchema,
} from '@spamkt/shared';

export type Classified = {
  status: number;
  code?: string;
  detail?: string;
  /** Retry-After header (seconds). */
  retryAfter?: number;
  /** An expected, already-reported 5xx: no `request failed` line, a warn access line. */
  quiet?: boolean;
  details?: { dates: string[] } | OrderShortageDetails;
  lineNo?: number;
};

/** Retry-After (seconds) of a 503 for a failed tenant directory lookup. */
export const HOST_LOOKUP_RETRY_AFTER_S = 1;

/** body-parser's (raw-body's) error types: the request itself was malformed. */
const BODY_PARSER_TYPES = new Set<unknown>([
  ...['entity.parse.failed', 'entity.too.large', 'entity.verify.failed', 'request.aborted'],
  ...['encoding.unsupported', 'charset.unsupported', 'parameters.too.many'],
  ...['request.size.invalid', 'stream.encoding.set', 'stream.not.readable'],
]);

/** The app's own error: the only source of a business `code` (and a 4xx `detail`) for clients. */
export class AppException extends HttpException {
  constructor(
    status: number,
    readonly code: string,
    readonly detail?: string,
    /** A 503's Retry-After, and quiet: expected and reported (rate-limited) by the thrower. */
    readonly retry: Pick<Classified, 'retryAfter' | 'quiet'> = {},
    readonly details?: { dates: string[] } | OrderShortageDetails,
    readonly lineNo?: number,
  ) {
    super({ code }, status);
  }
}

function classify(error: unknown): Classified {
  // withTenant: DB_CLOSED (shutting down) → 503; TX_*/TENANT_* → 500, their code in the log only.
  // Host lookups: HOST_LOOKUP_FAILED/BUSY → quiet 503 + Retry-After; HOST_INVALID is a 500.
  if (error instanceof DbAccessError) {
    switch (error.code) {
      case 'DB_CLOSED':
        return { status: 503 };
      case 'HOST_LOOKUP_FAILED':
      case 'HOST_LOOKUP_BUSY':
        return { status: 503, retryAfter: HOST_LOOKUP_RETRY_AFTER_S, quiet: true };
      default:
        return { status: 500 };
    }
  }
  if (error instanceof AppException) {
    const { code, detail } = error;
    const status = error.getStatus();
    if (!ERROR_CODE_PATTERN.test(code)) return { status };
    const safe =
      typeof detail === 'string' && detail.length <= PROBLEM_DETAIL_MAX ? detail : undefined;
    const overlap =
      status === 409 && code === 'SHIFT_OVERLAP'
        ? shiftOverlapDetailsSchema.safeParse(error.details)
        : undefined;
    const shortage =
      status === 422 && code === 'ORDER_INSUFFICIENT_STOCK'
        ? orderShortageDetailsSchema.safeParse(error.details)
        : undefined;
    const lineNo =
      status === 409 &&
      code === 'INSUFFICIENT_STOCK' &&
      Number.isSafeInteger(error.lineNo) &&
      (error.lineNo ?? 0) >= 1 &&
      (error.lineNo ?? 0) <= STOCK_LINES_MAX
        ? error.lineNo
        : undefined;
    // toProblem turns a status outside 400–599 into a 500: a detail only on a real 4xx.
    return {
      status,
      code,
      detail: status >= 400 && status < 500 ? safe : undefined,
      ...error.retry,
      ...(overlap?.success
        ? { details: overlap.data }
        : shortage?.success
          ? { details: shortage.data }
          : {}),
      ...(lineNo === undefined ? {} : { lineNo }),
    };
  }
  // Any other HttpException (Nest's, a library's, or Express' SyntaxError/URIError that Nest 12's
  // ExpressAdapter.mapException turns into BadRequestException): its status only, never its body.
  if (error instanceof HttpException) return { status: error.getStatus() };
  // Only body-parser's 4xx (by its `type`) are the client's; any other error is a server failure,
  // whatever status it carries (createError(404), an S3 403, an upstream response...).
  const { status, type } = (error ?? {}) as { status?: unknown; type?: unknown };
  const parser = BODY_PARSER_TYPES.has(type) && typeof status === 'number';
  return { status: parser && status >= 400 && status < 500 ? status : 500 };
}

function safeClassify(error: unknown): Classified {
  try {
    return classify(error);
  } catch {
    return { status: 500 }; // a hostile value (revoked Proxy, throwing getter): never rethrow
  }
}

export function toProblem(
  error: unknown,
  req: Request,
  classified: Classified = safeClassify(error),
): Problem {
  const status = classified.status >= 400 && classified.status <= 599 ? classified.status : 500;
  const name = STATUS_CODES[status];
  const route = routeOf(req);
  const title = name ?? (status < 500 ? 'Client Error' : 'Internal Server Error');
  const problem: Problem = {
    type: 'about:blank',
    title,
    status,
    // 502 Bad Gateway → BAD_GATEWAY, unknown 4xx → CLIENT_ERROR, 500 and unknown 5xx → INTERNAL_ERROR.
    code: classified.code ?? errorCodeForStatus(status),
    // The route pattern (or /:unmatched): never raw ids, phones or tokens.
    instance: route === UNMATCHED_ROUTE ? '/:unmatched' : route,
    requestId: requestIdOf(req),
  };
  if (classified.detail !== undefined) problem.detail = classified.detail;
  if (classified.details !== undefined) Object.assign(problem, { details: classified.details });
  if (classified.lineNo !== undefined) Object.assign(problem, { lineNo: classified.lineNo });
  return problem;
}

/** Answers `error` as a problem; 5xx are logged (allowlisted error fields) on the request's logger. */
export function sendProblem(
  error: unknown,
  req: Request,
  res: Response,
  fallback: AppLogger,
): void {
  const classified = safeClassify(error);
  const problem = toProblem(error, req, classified);
  const log = (req as Request & { log?: AppLogger }).log ?? fallback;
  const quiet = classified.quiet === true && problem.status >= 500;
  if (quiet) markExpectedUnavailable(res);
  else if (problem.status >= 500) log.error(LOG.requestFailed, { err: error, code: problem.code });
  if (res.headersSent) {
    destroyResponse(res); // a partial response cannot become a problem; cut it off (logged as error)
    return;
  }
  if (classified.retryAfter !== undefined) res.set('Retry-After', String(classified.retryAfter));
  res
    .status(problem.status)
    .set('Cache-Control', 'no-store')
    .type(PROBLEM_CONTENT_TYPE)
    .send(JSON.stringify(problem));
}

/** Global Nest filter: every exception from routing, body parsing, guards, pipes or handlers. */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  constructor(private readonly logger: AppLogger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() !== 'http') throw exception; // WebSocket/RPC handle their own errors
    const http = host.switchToHttp();
    sendProblem(exception, http.getRequest<Request>(), http.getResponse<Response>(), this.logger);
  }
}
