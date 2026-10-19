// Every API error is an RFC 9457 problem (definition-of-done §4) with a stable `code`: an explicit
// business code (`new ConflictException({ code: 'SLOT_TAKEN', detail })`) or one from the status.
// `detail` only accompanies such a code on a 4xx; framework messages, stacks, SQL and 5xx messages
// are never sent. Unknown errors are 500 INTERNAL_ERROR, logged server side with their stack.
import { STATUS_CODES } from 'node:http';
import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { DbAccessError } from '../db/index.js';
import { type Logger, requestIdOf, routeOf } from '../logger/http-logging.js';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

const BUSINESS_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
const MAX_DETAIL = 500;

export interface Problem {
  type: 'about:blank';
  title: string;
  status: number;
  code: string;
  instance: string;
  requestId: string;
  detail?: string;
}

type Classified = { status: number; code?: string; detail?: string };

function classify(error: unknown): Classified {
  // withTenant's stable codes: DB_CLOSED (shutting down) is a 503; TX_* / TENANT_* are internal
  // failures, so the client sees 500 INTERNAL_ERROR and the DbAccessError code stays in the log.
  if (error instanceof DbAccessError) return { status: error.code === 'DB_CLOSED' ? 503 : 500 };
  if (error instanceof HttpException) {
    const status = error.getStatus();
    const body = error.getResponse();
    if (typeof body === 'object' && body !== null) {
      const { code, detail } = body as { code?: unknown; detail?: unknown };
      if (typeof code === 'string' && BUSINESS_CODE.test(code)) {
        const safe = typeof detail === 'string' && detail.length <= MAX_DETAIL ? detail : undefined;
        return { status, code, detail: status < 500 ? safe : undefined };
      }
    }
    return { status };
  }
  // Framework errors raised before a handler: body-parser (http-errors with `expose`) and the
  // router's undecodable path parameter (a URIError). Only their 4xx status is used, never the text.
  // Any other error is a server failure, whatever status it carries (an S3 403, a gateway 404...).
  const { status, expose } = (error ?? {}) as { status?: unknown; expose?: unknown };
  const framework = expose === true || error instanceof URIError;
  const client = framework && typeof status === 'number' && status >= 400 && status < 500;
  return { status: client ? status : 500 };
}

export function toProblem(error: unknown, req: Request): Problem {
  const classified = classify(error);
  const status = classified.status >= 400 && classified.status <= 599 ? classified.status : 500;
  const name = STATUS_CODES[status];
  const title = name ?? (status < 500 ? 'Client Error' : 'Internal Server Error');
  // 502 Bad Gateway → BAD_GATEWAY, unknown 4xx → CLIENT_ERROR, 500 and unknown 5xx → INTERNAL_ERROR.
  const internal = status === 500 || (name === undefined && status >= 500);
  const named = internal ? 'INTERNAL_ERROR' : title.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  const problem: Problem = {
    type: 'about:blank',
    title,
    status,
    code: classified.code ?? named,
    instance: routeOf(req), // the route pattern: never raw ids, phones or tokens
    requestId: requestIdOf(req),
  };
  if (classified.detail !== undefined) problem.detail = classified.detail;
  return problem;
}

/** Answers `error` as a problem; 5xx are logged (with stack) on the request's logger. */
export function sendProblem(error: unknown, req: Request, res: Response, fallback: Logger): void {
  const problem = toProblem(error, req);
  const log = (req as Request & { log?: Logger }).log ?? fallback;
  if (problem.status >= 500) log.error({ err: error, code: problem.code }, 'request failed');
  if (res.headersSent) {
    res.destroy(); // a partial response cannot become a problem; cut it off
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
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() !== 'http') throw exception; // WebSocket/RPC handle their own errors
    const http = host.switchToHttp();
    sendProblem(exception, http.getRequest<Request>(), http.getResponse<Response>(), this.logger);
  }
}
