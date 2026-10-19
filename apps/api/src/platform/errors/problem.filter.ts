// Every API error is an RFC 9457 problem (definition-of-done §4): Content-Type
// application/problem+json, { type, title, status, code, instance, requestId, detail? }.
//
// - `code` is stable, for the frontend to translate: an explicit business code given as
//   `new ConflictException({ code: 'SLOT_TAKEN', detail: '…' })`, else one derived from the status.
// - `detail` is sent only with such an explicit code on a 4xx, i.e. text written for the client.
//   Framework messages (they may echo the URL or parser internals), stack traces, SQL and the
//   message of any 5xx are never sent. 5xx errors are logged server side with their stack.
// - Unknown errors become 500 INTERNAL_ERROR. The requestId lets support find the log line.
import { STATUS_CODES } from 'node:http';
import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { type Logger, requestIdOf } from '../logger/http-logging.js';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

const STATUS_CODE_NAMES: Readonly<Record<number, string>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  406: 'NOT_ACCEPTABLE',
  409: 'CONFLICT',
  410: 'GONE',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  422: 'UNPROCESSABLE_ENTITY',
  429: 'TOO_MANY_REQUESTS',
  503: 'SERVICE_UNAVAILABLE',
};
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

interface Classified {
  status: number;
  code?: string;
  detail?: string;
}

function classify(error: unknown): Classified {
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
  // http-errors convention (body-parser and other Express middleware): a client error to expose.
  const { status, expose } = (error ?? {}) as { status?: unknown; expose?: unknown };
  if (expose === true && typeof status === 'number' && status >= 400 && status < 500) {
    return { status };
  }
  return { status: 500 };
}

export function toProblem(error: unknown, req: Request): Problem {
  const classified = classify(error);
  const status = classified.status >= 400 && classified.status <= 599 ? classified.status : 500;
  const fallback = STATUS_CODE_NAMES[status] ?? (status < 500 ? 'CLIENT_ERROR' : 'INTERNAL_ERROR');
  const problem: Problem = {
    type: 'about:blank',
    title: STATUS_CODES[status] ?? (status < 500 ? 'Client Error' : 'Internal Server Error'),
    status,
    code: classified.code ?? fallback,
    instance: (req.originalUrl || req.url).split('?')[0] ?? '',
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

/** Global Nest filter: every exception thrown by routing, guards, pipes or handlers. */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    sendProblem(exception, http.getRequest<Request>(), http.getResponse<Response>(), this.logger);
  }
}

/** Express error middleware, after all routes: errors raised before Nest (e.g. malformed JSON). */
export const problemErrorHandler =
  (logger: Logger) =>
  // Express recognizes an error handler by its four parameters.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  (error: unknown, req: Request, res: Response, _next: NextFunction) =>
    sendProblem(error, req, res, logger);
