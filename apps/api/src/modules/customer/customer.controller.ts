// S3-10a; US-CUS-01/04. The guard gates the route; the service reloads the data scope.
import { Controller, Get, Header, Inject, Req } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiQuery,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { parseBranchFilter } from '../rbac/scope-sql.js';
import { CustomerService } from './customer.service.js';

class CustomerBranchDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
}
class CustomerTagRefDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ minLength: 1, maxLength: 40 }) name!: string;
  @ApiProperty({ enum: [...shared.CUSTOMER_TAG_COLORS] })
  color!: shared.CustomerListItem['tags'][number]['color'];
}
class CustomerSaleAssigneeDto {
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty() name!: string;
}
export class CustomerListItemDto implements shared.CustomerListItem {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, nullable: true }) name!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    pattern: '^(0[1-9]xx xxx [0-9]{3}|xxxx xxx (?:[0-9]{3}|xxx))$',
    description: 'Always masked, including for customer.phone.full holders.',
  })
  phone!: string | null;
  @ApiProperty({ type: [CustomerTagRefDto], maxItems: 100 }) tags!: shared.CustomerListItem['tags'];
  @ApiProperty({ type: CustomerBranchDto })
  primaryBranch!: shared.CustomerListItem['primaryBranch'];
  @ApiProperty({ enum: [...shared.CUSTOMER_SOURCES] }) source!: shared.CustomerListItem['source'];
  @ApiProperty({ enum: [...shared.CUSTOMER_TIERS] }) tier!: shared.CustomerListItem['tier'];
  @ApiProperty({ enum: [...shared.CUSTOMER_STAGES] }) stage!: shared.CustomerListItem['stage'];
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: [CustomerSaleAssigneeDto], maxItems: 20 })
  saleAssignees!: shared.CustomerListItem['saleAssignees'];
}
export class CustomerListDto implements shared.CustomerList {
  @ApiProperty({ type: [CustomerListItemDto], maxItems: 50 }) items!: CustomerListItemDto[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
export const CUSTOMER_MODELS = {
  CustomerBranchDto,
  CustomerTagRefDto,
  CustomerSaleAssigneeDto,
  CustomerListItemDto,
  CustomerListDto,
};
const query = (name: string, schema: SchemaObject) => ({ name, required: false, schema });
@ApiTags('customers')
@Controller('customers')
export class CustomerController {
  constructor(@Inject(CustomerService) private readonly customers: CustomerService) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.view')
  @ApiOperation({ operationId: 'listCustomers' })
  @ApiQuery(query('q', { type: 'string', minLength: 2, maxLength: 100 }))
  @ApiQuery({
    ...query('tagId', { type: 'array', maxItems: 10, items: { type: 'string', format: 'uuid' } }),
    style: 'form',
    explode: true,
  })
  @ApiQuery({ name: 'source', required: false, enum: [...shared.CUSTOMER_SOURCES] })
  @ApiQuery({ name: 'tier', required: false, enum: [...shared.CUSTOMER_TIERS] })
  @ApiQuery({ name: 'stage', required: false, enum: [...shared.CUSTOMER_STAGES] })
  @ApiQuery(query('assigneeUserId', { type: 'string', format: 'uuid' }))
  @ApiQuery(query('branchIds', { type: 'string', description: 'UUIDs or all; narrows scope.' }))
  @ApiQuery(query('cursor', { type: 'string', maxLength: 200 }))
  @ApiQuery(query('limit', { type: 'integer', minimum: 1, maximum: 50, default: 30 }))
  @ApiOkResponse({ type: CustomerListDto })
  @ApiProblemResponse(400, 'Invalid query (BAD_REQUEST, INVALID_BRANCH_FILTER).')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.view (PERMISSION_DENIED).')
  async list(@Req() req: Request): Promise<shared.CustomerList> {
    const branchFilter = parseBranchFilter(req.query);
    const query = { ...req.query };
    delete query.branchIds;
    scopeAccessOf(req, 'customer.view', branchFilter);
    return guarded(this.customers.list(actorOf(req), branchFilter, query));
  }
}
