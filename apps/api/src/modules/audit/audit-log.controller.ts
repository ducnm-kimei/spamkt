// GET /api/audit-logs (S1-23a; US-AUD-04, P-02; CLAUDE.md invariants 2, 7, 8). Only `audit.view` at
// scope `all` reads the tenant's audit trail: `branch` is not grantable (audit rows have no branch
// yet, permissions.md §2 rule 4) and any other scope is refused here too, so no narrower grant can
// ever see everything. A caller without the permission is a 403; the tenant comes only from the
// Host (RLS). Opening the trail is not itself audited (a read of ids and codes, no new data).
import { Controller, Get, Header, Query, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  AUDIT_LOG_PAGE_LIMIT_DEFAULT,
  AUDIT_LOG_PAGE_LIMIT_MAX,
  AUDIT_LOG_RANGE_DEFAULT_DAYS,
  AUDIT_LOG_RANGE_MAX_DAYS,
  AUTH_ERROR_CODES,
  type AuditLogListResponse,
  auditLogListQuerySchema,
  auditLogListResponseSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { principalOf } from '../auth/auth.guard.js';
import { guarded } from '../auth/me-sessions.controller.js';
import { PERMISSION_DENIED, scopeAccessOf } from '../rbac/permission.guard.js';
import { decodeCursor, listAuditLogs } from './audit-log.repository.js';
import { AuditLogListDto } from './audit-log.dto.js';

const DAY_MS = 86_400_000;

@ApiTags('audit-logs')
@Controller('audit-logs')
@RequirePermission('audit.view')
export class AuditLogController {
  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiQuery({ name: 'from', required: false, schema: { type: 'string', format: 'date-time' } })
  @ApiQuery({ name: 'to', required: false, schema: { type: 'string', format: 'date-time' } })
  @ApiQuery({ name: 'actorId', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({ name: 'action', required: false, schema: { type: 'string', maxLength: 80 } })
  @ApiQuery({ name: 'objectType', required: false, schema: { type: 'string' } })
  @ApiQuery({ name: 'objectId', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string' } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: {
      type: 'integer',
      minimum: 1,
      maximum: AUDIT_LOG_PAGE_LIMIT_MAX,
      default: AUDIT_LOG_PAGE_LIMIT_DEFAULT,
    },
  })
  @ApiOperation({
    operationId: 'listAuditLogs',
    summary: `Audit trail of the tenant, newest first; window defaults to ${AUDIT_LOG_RANGE_DEFAULT_DAYS} days, at most ${AUDIT_LOG_RANGE_MAX_DAYS}.`,
  })
  @ApiOkResponse({ type: AuditLogListDto })
  @ApiProblemResponse(
    400,
    `Unknown or malformed query, a window longer than ${AUDIT_LOG_RANGE_MAX_DAYS} days, a malformed cursor or one used with a different from/to than it was issued for (${API_ERROR_CODES.BAD_REQUEST}).`,
  )
  @ApiProblemResponse(401, 'Not signed in (AUTH_UNAUTHENTICATED).')
  @ApiProblemResponse(403, `Missing audit.view at scope all (${PERMISSION_DENIED}).`)
  async list(@Req() req: Request, @Query() query: unknown): Promise<AuditLogListResponse> {
    const principal = principalOf(req);
    if (principal === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
    const access = scopeAccessOf(req, 'audit.view');
    if (access.scope?.all !== true) throw new AppException(403, PERMISSION_DENIED);
    const parsed = auditLogListQuerySchema.safeParse(query ?? {});
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const q = parsed.data;
    const after = q.cursor === undefined ? undefined : decodeCursor(q.cursor);
    if (q.cursor !== undefined && after === undefined) {
      throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    }
    // A cursor pages the window it was issued for; a different explicit window is refused.
    if (
      after !== undefined &&
      ((q.from !== undefined && q.from.getTime() !== after.from) ||
        (q.to !== undefined && q.to.getTime() !== after.to))
    ) {
      throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    }
    const to = after ? new Date(after.to) : (q.to ?? new Date());
    const from = after
      ? new Date(after.from)
      : (q.from ?? new Date(to.getTime() - AUDIT_LOG_RANGE_DEFAULT_DAYS * DAY_MS));
    if (from > to || to.getTime() - from.getTime() > AUDIT_LOG_RANGE_MAX_DAYS * DAY_MS) {
      throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    }
    const page = await guarded(
      withTenant(principal.tenantId, (tx) => listAuditLogs(tx, { from, to }, q, after)),
    );
    return auditLogListResponseSchema.parse(page);
  }
}
