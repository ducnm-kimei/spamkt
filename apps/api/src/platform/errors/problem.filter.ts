// Every API error is an RFC 9457 problem (definition-of-done §4) with a stable `code`: a business
// code from the app's own AppException (`new AppException(409, 'SLOT_TAKEN', detail)`) or one from
// the status. `detail` only accompanies such a code on a 4xx; framework messages, stacks, SQL, 5xx
// messages and any other error's code/detail/body are never sent. Unknown errors are 500
// INTERNAL_ERROR, logged server side (type and code).
import { STATUS_CODES } from 'node:http';
import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { DbAccessError } from '../db/index.js';
import { destroyResponse, requestIdOf, routeOf } from '../logger/http-logging.js';
import { type AppLogger, LOG, UNMATCHED_ROUTE } from '@spamkt/logger';
import {
  ERROR_CODE_PATTERN as BUSINESS_CODE,
  PROBLEM_CONTENT_TYPE,
  PROBLEM_DETAIL_MAX as MAX_DETAIL,
  type Problem,
} from '@spamkt/shared';

// The wire contract lives in @spamkt/shared (problemSchema, which apps/web parses); re-exported so
// existing imports keep working.
export { PROBLEM_CONTENT_TYPE, type Problem };

type Classified = { status: number; code?: string; detail?: string };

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
  ) {
    super({ code }, status);
  }
}

function classify(error: unknown): Classified {
  // withTenant: DB_CLOSED (shutting down) → 503; TX_*/TENANT_* → 500, their code in the log only.
  if (error instanceof DbAccessError) return { status: error.code === 'DB_CLOSED' ? 503 : 500 };
  if (error instanceof AppException) {
    const { code, detail } = error;
    const status = error.getStatus();
    if (!BUSINESS_CODE.test(code)) return { status };
    const safe = typeof detail === 'string' && detail.length <= MAX_DETAIL ? detail : undefined;
    // toProblem turns a status outside 400–599 into a 500: a detail only on a real 4xx.
    return { status, code, detail: status >= 400 && status < 500 ? safe : undefined };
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

export function toProblem(error: unknown, req: Request): Problem {
  let classified: Classified;
  try {
    classified = classify(error);
  } catch {
    classified = { status: 500 }; // a hostile value (revoked Proxy, throwing getter): never rethrow
  }
  const status = classified.status >= 400 && classified.status <= 599 ? classified.status : 500;
  const name = STATUS_CODES[status];
  const route = routeOf(req);
  const title = name ?? (status < 500 ? 'Client Error' : 'Internal Server Error');
  // 502 Bad Gateway → BAD_GATEWAY, unknown 4xx → CLIENT_ERROR, 500 and unknown 5xx → INTERNAL_ERROR.
  const internal = status === 500 || (name === undefined && status >= 500);
  const named = internal ? 'INTERNAL_ERROR' : title.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  const problem: Problem = {
    type: 'about:blank',
    title,
    status,
    code: classified.code ?? named,
    // The route pattern (or /:unmatched): never raw ids, phones or tokens.
    instance: route === UNMATCHED_ROUTE ? '/:unmatched' : route,
    requestId: requestIdOf(req),
  };
  if (classified.detail !== undefined) problem.detail = classified.detail;
  return problem;
}

/** Answers `error` as a problem; 5xx are logged (allowlisted error fields) on the request's logger. */
export function sendProblem(
  error: unknown,
  req: Request,
  res: Response,
  fallback: AppLogger,
): void {
  const problem = toProblem(error, req);
  const log = (req as Request & { log?: AppLogger }).log ?? fallback;
  if (problem.status >= 500) log.error(LOG.requestFailed, { err: error, code: problem.code });
  if (res.headersSent) {
    destroyResponse(res); // a partial response cannot become a problem; cut it off (logged as error)
    return;
  }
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
