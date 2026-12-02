import {
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiQuery,
  ApiTags,
  PartialType,
  PickType,
} from '@nestjs/swagger';
import type { Supplier } from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated, RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { SuppliersService } from './suppliers.service.js';

class CreateSupplierBodyDto {
  @ApiProperty({ minLength: 1, maxLength: 200 }) name!: string;
  @ApiProperty({ type: String, required: false, minLength: 1, maxLength: 100 })
  contactName?: string;
  @ApiProperty({ type: String, required: false, pattern: '^\\+[1-9][0-9]{6,14}$' })
  phoneE164?: string;
  @ApiProperty({ type: String, required: false, format: 'email', maxLength: 200 }) email?: string;
  @ApiProperty({ type: String, required: false, minLength: 1, maxLength: 1000 }) note?: string;
}
class SupplierDto extends PickType(CreateSupplierBodyDto, ['name'] as const) implements Supplier {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, nullable: true, maxLength: 100 }) contactName!: string | null;
  @ApiProperty({ type: String, nullable: true, pattern: '^\\+[1-9][0-9]{6,14}$' }) phoneE164!:
    string | null;
  @ApiProperty({ type: String, nullable: true, format: 'email', maxLength: 200 }) email!:
    string | null;
  @ApiProperty({ type: String, nullable: true, maxLength: 1000 }) note!: string | null;
  @ApiProperty({ enum: ['active', 'archived'] }) status!: Supplier['status'];
  @ApiProperty({ type: String, nullable: true, format: 'date-time' }) archivedAt!: string | null;
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
}
class UpdateSupplierBodyDto extends PartialType(
  PickType(SupplierDto, ['name', 'contactName', 'phoneE164', 'email', 'note'] as const),
) {
  @ApiProperty({ type: 'integer', minimum: 1 }) expectedVersion!: number;
}
class SupplierPageDto {
  @ApiProperty({ type: [SupplierDto] }) items!: SupplierDto[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
const ID = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const DENIED =
  'PERMISSION_DENIED or INVENTORY_DISABLED; supplier writes require inventory.manage all.';
@ApiTags('inventory')
@Controller('inventory/suppliers')
export class SuppliersController {
  constructor(@Inject(SuppliersService) private readonly svc: SuppliersService) {}
  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listSuppliers' })
  @ApiQuery({
    name: 'status',
    required: false,
    schema: { type: 'string', enum: ['active', 'archived', 'all'], default: 'active' },
  })
  @ApiQuery({ name: 'q', required: false, type: String })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 50, default: 50 },
  })
  @ApiOkResponse({ type: SupplierPageDto })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid filters, limit or cursor.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  list(@Req() req: Request, @Query() query: unknown) {
    return guarded(this.svc.list(actorOf(req), query));
  }
  @Get(':id')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getSupplier' })
  @ApiParam(ID)
  @ApiOkResponse({ type: SupplierDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing or foreign supplier.')
  get(@Req() req: Request, @Param('id') id: string) {
    return guarded(this.svc.get(actorOf(req), id));
  }
  @Post()
  @HttpCode(201)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createSupplier' })
  @ApiBody({ type: CreateSupplierBodyDto })
  @ApiCreatedResponse({ type: SupplierDto })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid body.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  create(@Req() req: Request) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.create(actorOf(req), req.body as unknown, auditContextOf(req)));
  }
  @Patch(':id')
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'updateSupplier' })
  @ApiParam(ID)
  @ApiBody({ type: UpdateSupplierBodyDto })
  @ApiOkResponse({ type: SupplierDto })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid body; name cannot be cleared.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing or foreign supplier.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT.')
  update(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.update(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }
  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'archiveSupplier' })
  @ApiParam(ID)
  @ApiOkResponse({ type: SupplierDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing or foreign supplier.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT.')
  archive(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.setArchived(actorOf(req), id, true, auditContextOf(req)));
  }
  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'restoreSupplier' })
  @ApiParam(ID)
  @ApiOkResponse({ type: SupplierDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing or foreign supplier.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT.')
  restore(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.setArchived(actorOf(req), id, false, auditContextOf(req)));
  }
}
