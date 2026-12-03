import {
  applyDecorators,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated, RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { PendingIssuesService } from './pending-issues.service.js';

const schemaOf = (schema: z.ZodType) =>
  z.toJSONSchema(schema, { target: 'openapi-3.0' }) as SchemaObject;
const response = (schema: z.ZodType) => ApiOkResponse({ schema: schemaOf(schema) });
const write = () =>
  applyDecorators(
    RequirePermission('inventory.manage'),
    HttpCode(200),
    Header('Cache-Control', 'no-store'),
    ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } }),
    response(shared.pendingIssueSchema),
    ApiProblemResponse(404, 'NOT_FOUND: malformed, missing, foreign or uncovered issue.'),
  );
@ApiTags('inventory')
@Controller('inventory/pending-issues')
@ApiProblemResponse(401, 'Unauthenticated.')
@ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.')
export class PendingIssuesController {
  constructor(@Inject(PendingIssuesService) private readonly svc: PendingIssuesService) {}
  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listPendingIssues' })
  @ApiQuery({
    name: 'status',
    required: false,
    schema: { type: 'string', enum: ['open', 'resolved', 'all'], default: 'open' },
  })
  @ApiQuery({ name: 'warehouseId', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 50, default: 50 },
  })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid filters, limit or cursor.')
  @response(shared.pendingIssuePageSchema)
  list(@Req() req: Request, @Query() query: unknown) {
    return guarded(this.svc.list(actorOf(req), query));
  }
  @Post(':id/retry')
  @write()
  @ApiOperation({ operationId: 'retryPendingIssue' })
  @ApiProblemResponse(
    409,
    'PENDING_ISSUE_RESOLVED, DEFAULT_WAREHOUSE_REQUIRED or INSUFFICIENT_STOCK.',
  )
  @ApiProblemResponse(422, 'WAREHOUSE_ARCHIVED.')
  retry(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.retry(actorOf(req), id, auditContextOf(req)));
  }
  @Post(':id/dismiss')
  @write()
  @ApiOperation({ operationId: 'dismissPendingIssue' })
  @ApiBody({ schema: schemaOf(shared.pendingIssueDismissBodySchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST: a reason of 1–500 characters is required.')
  @ApiProblemResponse(409, 'PENDING_ISSUE_RESOLVED.')
  dismiss(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.dismiss(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }
}
