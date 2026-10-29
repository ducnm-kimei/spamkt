// Own sessions (S1-09e; US-TEN-06; CLAUDE.md invariants 2, 7, 8): /api/me/sessions. Authenticated
// mode, no permission: every user manages their own sessions. The subject is ONLY the verified
// principal (principalOf), never a parameter; a session id of another user or tenant is 404.
//   GET    /me/sessions       live sessions, cursor/limit (cursor = last id of the previous page)
//   GET    /me/sessions/:id   one live session
//   DELETE /me/sessions       revoke every OTHER session; the current one stays
//   DELETE /me/sessions/:id   revoke one, the current one included (its token fails next request)
// Answers carry SessionSummary only (no token, hash or IP) and Cache-Control: no-store.
import {
  applyDecorators,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  SESSION_DEVICE_LABEL_MAX,
  SESSION_LIST_DEFAULT_LIMIT,
  SESSION_LIST_MAX_LIMIT,
  type SessionList,
  type SessionListQuery,
  type SessionSummary,
  sessionListQuerySchema,
  sessionListSchema,
  sessionSummarySchema,
} from '@spamkt/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { requestIdOf } from '../../platform/logger/http-logging.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated } from '../../platform/security/route-access.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { type ApiConfig, InjectApiConfig } from '../../platform/config/config.module.js';
import { cookieOf, deviceOf } from './auth.controller.js';
import { isDatabaseUnavailable, principalOf, SESSION_CHECK_RETRY_AFTER_S } from './auth.guard.js';
import { getLiveSession, listLiveSessions } from './session-management.repository.js';
import { type SessionActor, SessionManagementService } from './session-management.service.js';

export class SessionSummaryDto implements SessionSummary {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, nullable: true, minLength: 1, maxLength: SESSION_DEVICE_LABEL_MAX })
  deviceLabel!: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time' })
  lastSeenAt!: string;

  @ApiProperty({ format: 'date-time' })
  idleExpiresAt!: string;

  @ApiProperty({ format: 'date-time' })
  expiresAt!: string;

  @ApiProperty({ description: 'The session of the access token that made this request.' })
  isCurrent!: boolean;
}

export class SessionListDto implements SessionList {
  @ApiProperty({ type: [SessionSummaryDto], maxItems: SESSION_LIST_MAX_LIMIT })
  items!: SessionSummaryDto[];

  @ApiProperty({ type: String, format: 'uuid', nullable: true, description: 'Next `cursor`.' })
  nextCursor!: string | null;
}

/** Swagger classes of the session controllers, checked against the zod contracts by the tests. */
export const SESSION_MODELS = { SessionSummaryDto, SessionListDto };

/** OpenAPI description of the list query (cursor, limit); the repository validates it. */
export const SessionListQueryDocs = () =>
  applyDecorators(
    ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', format: 'uuid' } }),
    ApiQuery({
      name: 'limit',
      required: false,
      schema: {
        type: 'integer',
        minimum: 1,
        maximum: SESSION_LIST_MAX_LIMIT,
        default: SESSION_LIST_DEFAULT_LIMIT,
      },
    }),
  );

/** Validates the list query before any transaction (400); the repository takes the string form. */
export function listQueryOf(query: unknown): SessionListQuery {
  const parsed = sessionListQuerySchema.safeParse(query);
  if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
  return {
    ...(parsed.data.cursor === undefined ? {} : { cursor: parsed.data.cursor }),
    limit: String(parsed.data.limit),
  };
}

const uuid = z.uuid();
/** A path id that is not a UUID is a malformed request (400), not a lookup. */
export function uuidParam(value: string): string {
  if (!uuid.safeParse(value).success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
  return value.toLowerCase();
}

/** The caller's verified identity (401 without). */
export function actorOf(req: Request): SessionActor {
  const principal = principalOf(req);
  if (principal === undefined) {
    throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
  }
  const { tenantId, userId, sessionId } = principal;
  return { tenantId, userId, sessionId };
}

/** Audit context: trusted IP, coarse device, request id. */
export function auditContextOf(req: Request): AuditContext {
  const requestId = requestIdOf(req) || undefined;
  return {
    ...(req.ip === undefined ? {} : { ip: req.ip }),
    device: deviceOf(req.headers['user-agent']).device,
    ...(requestId === undefined ? {} : { requestId }),
  };
}

/** An unreachable database is a quiet 503 + Retry-After, as in AuthGuard; other errors pass. */
export const guarded = <T>(work: Promise<T>): Promise<T> =>
  work.catch((error: unknown) => {
    throw isDatabaseUnavailable(error)
      ? new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE, undefined, {
          retryAfter: SESSION_CHECK_RETRY_AFTER_S,
          quiet: true,
        })
      : error;
  });

const readTx = <T>(actor: SessionActor, work: (tx: Tx) => Promise<T>) =>
  guarded(withTenant(actor.tenantId, work));

@ApiTags('sessions')
@Controller('me/sessions')
@Authenticated()
export class MeSessionsController {
  constructor(
    @Inject(SessionManagementService) private readonly sessions: SessionManagementService,
    @InjectApiConfig() private readonly config: ApiConfig,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @SessionListQueryDocs()
  @ApiOperation({ operationId: 'listMySessions', summary: 'My live sessions, newest first.' })
  @ApiOkResponse({ type: SessionListDto })
  @ApiProblemResponse(400, `Malformed cursor or limit (${API_ERROR_CODES.BAD_REQUEST}).`)
  async list(@Req() req: Request, @Query() query: unknown): Promise<SessionList> {
    const actor = actorOf(req);
    const parsed = listQueryOf(query);
    const page = await readTx(actor, (tx) =>
      listLiveSessions(tx, actor.userId, parsed, actor.sessionId),
    );
    return sessionListSchema.parse(page);
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getMySession', summary: 'One of my live sessions.' })
  @ApiOkResponse({ type: SessionSummaryDto })
  @ApiProblemResponse(404, `Not a live session of mine (${API_ERROR_CODES.NOT_FOUND}).`)
  async get(@Req() req: Request, @Param('id') id: string): Promise<SessionSummary> {
    const actor = actorOf(req);
    const sessionId = uuidParam(id);
    const found = await readTx(actor, (tx) =>
      getLiveSession(tx, actor.userId, sessionId, actor.sessionId),
    );
    if (found === undefined) throw scopedNotFound();
    return sessionSummarySchema.parse(found);
  }

  @Delete()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'revokeMyOtherSessions',
    summary: 'Revoke every session of mine except the current one.',
  })
  @ApiNoContentResponse({ description: 'Done (also when there was nothing to revoke).' })
  async revokeOthers(@Req() req: Request): Promise<void> {
    await guarded(this.sessions.revokeOtherSessions(actorOf(req), auditContextOf(req)));
  }

  @Delete(':id')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'revokeMySession',
    summary: 'Revoke one session of mine, the current one included.',
  })
  @ApiNoContentResponse({ description: 'Revoked.' })
  @ApiProblemResponse(404, `Not a live session of mine (${API_ERROR_CODES.NOT_FOUND}).`)
  async revoke(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
  ): Promise<void> {
    const out = await guarded(
      this.sessions.revokeOwnSession(actorOf(req), uuidParam(id), auditContextOf(req)),
    );
    // Like /auth/logout: the current session is gone, so is its refresh cookie.
    if (out.wasCurrent) {
      const auth = this.config.auth!;
      res.clearCookie(auth.refreshCookie.name, cookieOf(auth));
    }
  }
}
