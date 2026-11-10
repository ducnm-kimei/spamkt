// S3-10c; US-CUS-03; permissions.md §7.1 item 2h. Tag catalogue and custom field definitions
// (read customer.view, write tenant.settings), tag assignment (customer.edit within the customer
// scope). The guard gates the route; the service re-reads permissions and scope. no-store.
import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  type ApiPropertyOptions,
  ApiTags,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { DefinitionsService } from './definitions.service.js';

const COLORS = { enum: [...shared.CUSTOMER_TAG_COLORS] };
const TYPES = { enum: [...shared.CUSTOMER_FIELD_TYPES] };
const KEY = { pattern: shared.CUSTOMER_FIELD_KEY_PATTERN.source };
const OPTIONS: ApiPropertyOptions = {
  type: [String],
  minItems: 1,
  maxItems: shared.CUSTOMER_FIELD_OPTIONS_MAX,
  description: 'select only: 1-60 chars each, no duplicate.',
};
type Tag = shared.CustomerTagDef;
type Field = shared.CustomerFieldDef;
export class CustomerTagDefDto implements Tag {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ minLength: 1, maxLength: 40 }) name!: string;
  @ApiProperty(COLORS) color!: Tag['color'];
  @ApiProperty({ description: 'Archived tags stay on customers; no new attach.' })
  archived!: boolean;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
}
export class CustomerTagDefListDto implements shared.CustomerTagDefList {
  @ApiProperty({ type: [CustomerTagDefDto], maxItems: shared.CUSTOMER_TAG_MAX })
  items!: CustomerTagDefDto[];
}
export class CreateCustomerTagBodyDto implements shared.CreateCustomerTagBody {
  @ApiProperty({ minLength: 1, maxLength: 40, description: 'Unique in any case.' }) name!: string;
  @ApiProperty(COLORS) color!: Tag['color'];
}
export class UpdateCustomerTagBodyDto implements shared.UpdateCustomerTagBody {
  @ApiProperty({ required: false, minLength: 1, maxLength: 40 }) name?: string;
  @ApiProperty({ ...COLORS, required: false }) color?: Tag['color'];
  @ApiProperty({ required: false, description: 'false restores.' }) archived?: boolean;
}
export class CustomerFieldDefDto implements Field {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty(KEY) key!: string;
  @ApiProperty({ minLength: 1, maxLength: 60 }) label!: string;
  @ApiProperty(TYPES) type!: Field['type'];
  @ApiProperty({ ...OPTIONS, nullable: true }) options!: string[] | null;
  @ApiProperty({ type: 'integer', minimum: 0, maximum: 1000 }) sortOrder!: number;
  @ApiProperty() archived!: boolean;
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
}
export class CustomerFieldDefListDto implements shared.CustomerFieldDefList {
  @ApiProperty({ type: [CustomerFieldDefDto], maxItems: shared.CUSTOMER_FIELD_MAX })
  items!: CustomerFieldDefDto[];
}
export class CreateCustomerFieldBodyDto implements shared.CreateCustomerFieldBody {
  @ApiProperty({ ...KEY, description: 'Never changes.' }) key!: string;
  @ApiProperty({ minLength: 1, maxLength: 60 }) label!: string;
  @ApiProperty({ ...TYPES, description: 'Never changes.' }) type!: Field['type'];
  @ApiProperty({ ...OPTIONS, required: false }) options?: string[];
  @ApiProperty({ type: 'integer', minimum: 0, maximum: 1000, required: false }) sortOrder?: number;
}
export class UpdateCustomerFieldBodyDto implements shared.UpdateCustomerFieldBody {
  @ApiProperty({ type: 'integer', minimum: 1, description: 'Version last read.' }) version!: number;
  @ApiProperty({ required: false, minLength: 1, maxLength: 60 }) label?: string;
  @ApiProperty({ ...OPTIONS, required: false }) options?: string[];
  @ApiProperty({ type: 'integer', minimum: 0, maximum: 1000, required: false }) sortOrder?: number;
  @ApiProperty({ required: false, description: 'false restores.' }) archived?: boolean;
}
export const CUSTOMER_DEFINITION_MODELS = {
  CustomerTagDefDto,
  CustomerTagDefListDto,
  CreateCustomerTagBodyDto,
  UpdateCustomerTagBodyDto,
  CustomerFieldDefDto,
  CustomerFieldDefListDto,
  CreateCustomerFieldBodyDto,
  UpdateCustomerFieldBodyDto,
};

const ID = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const TAG_ID = { name: 'tagId', schema: { type: 'string', format: 'uuid' } } as const;
const C = shared.CUSTOMER_SETTINGS_ERROR_CODES;
const BAD = `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`;
const NO_VIEW = 'Missing customer.view (PERMISSION_DENIED).';
const NO_SETTINGS = 'Missing tenant.settings (PERMISSION_DENIED).';
const NO_EDIT = 'Missing customer.edit or customer.view (PERMISSION_DENIED).';
const MISSING = `Missing, another tenant's or malformed (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`;
const OUT = `Customer merged or outside customer.view/customer.edit, or ${MISSING}`;
const TAG_TAKEN = `a tag with that name in any case exists (${C.TAG_NAME_TAKEN})`;

@ApiTags('customers')
@Controller()
export class DefinitionsController {
  constructor(@Inject(DefinitionsService) private readonly defs: DefinitionsService) {}

  @Get('customer-tags')
  @RequirePermission('customer.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listCustomerTags', summary: 'All tags, archived included.' })
  @ApiOkResponse({ type: CustomerTagDefListDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_VIEW)
  async listTags(@Req() req: Request): Promise<shared.CustomerTagDefList> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.defs.listTags(actorOf(req)));
  }

  @Post('customer-tags')
  @HttpCode(201)
  @RequirePermission('tenant.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createCustomerTag' })
  @ApiBody({ type: CreateCustomerTagBodyDto })
  @ApiCreatedResponse({ type: CustomerTagDefDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SETTINGS)
  @ApiProblemResponse(
    409,
    `${shared.CUSTOMER_TAG_MAX} tags already (${C.TAG_LIMIT_REACHED}), or ${TAG_TAKEN}.`,
  )
  async createTag(@Req() req: Request): Promise<Tag> {
    scopeAccessOf(req, 'tenant.settings');
    return guarded(this.defs.createTag(actorOf(req), req.body as unknown, auditContextOf(req)));
  }

  @Patch('customer-tags/:id')
  @RequirePermission('tenant.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'updateCustomerTag', summary: 'Rename, recolor, (un)archive.' })
  @ApiParam(ID)
  @ApiBody({ type: UpdateCustomerTagBodyDto })
  @ApiOkResponse({ type: CustomerTagDefDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SETTINGS)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(409, `The new name: ${TAG_TAKEN}.`)
  async updateTag(@Req() req: Request, @Param('id') id: string): Promise<Tag> {
    scopeAccessOf(req, 'tenant.settings');
    return guarded(this.defs.updateTag(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }

  @Get('customer-fields')
  @RequirePermission('customer.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listCustomerFields', summary: 'By sortOrder, then key.' })
  @ApiOkResponse({ type: CustomerFieldDefListDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_VIEW)
  async listFields(@Req() req: Request): Promise<shared.CustomerFieldDefList> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.defs.listFields(actorOf(req)));
  }

  @Post('customer-fields')
  @HttpCode(201)
  @RequirePermission('tenant.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createCustomerField' })
  @ApiBody({ type: CreateCustomerFieldBodyDto })
  @ApiCreatedResponse({ type: CustomerFieldDefDto })
  @ApiProblemResponse(400, `${BAD} options iff type select.`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SETTINGS)
  @ApiProblemResponse(
    409,
    `${shared.CUSTOMER_FIELD_MAX} fields already (${C.FIELD_LIMIT_REACHED}), or the key exists (${C.FIELD_KEY_TAKEN}).`,
  )
  async createField(@Req() req: Request): Promise<Field> {
    scopeAccessOf(req, 'tenant.settings');
    return guarded(this.defs.createField(actorOf(req), req.body as unknown, auditContextOf(req)));
  }

  @Patch('customer-fields/:id')
  @RequirePermission('tenant.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'updateCustomerField', summary: 'Optimistic `version`.' })
  @ApiParam(ID)
  @ApiBody({ type: UpdateCustomerFieldBodyDto })
  @ApiOkResponse({ type: CustomerFieldDefDto })
  @ApiProblemResponse(400, `${BAD} key and type never change; options only for select.`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SETTINGS)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(409, `Stale version (${C.VERSION_CONFLICT}).`)
  async updateField(@Req() req: Request, @Param('id') id: string): Promise<Field> {
    scopeAccessOf(req, 'tenant.settings');
    return guarded(
      this.defs.updateField(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }

  @Put('customers/:id/tags/:tagId')
  @HttpCode(204)
  @RequirePermission('customer.edit')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'addCustomerTag', summary: 'Attach a tag (idempotent).' })
  @ApiParam(ID)
  @ApiParam(TAG_ID)
  @ApiNoContentResponse({ description: 'Attached (or already attached).' })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_EDIT)
  @ApiProblemResponse(404, `${OUT} Also a missing tag.`)
  @ApiProblemResponse(409, `The tag is archived (${C.TAG_ARCHIVED}).`)
  async addTag(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('tagId') tagId: string,
  ): Promise<void> {
    scopeAccessOf(req, 'customer.edit');
    await guarded(this.defs.setTag(actorOf(req), id, tagId, true, auditContextOf(req)));
  }

  @Delete('customers/:id/tags/:tagId')
  @HttpCode(204)
  @RequirePermission('customer.edit')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'removeCustomerTag', summary: 'Detach (archived tags too).' })
  @ApiParam(ID)
  @ApiParam(TAG_ID)
  @ApiNoContentResponse({ description: 'Detached (or was not attached).' })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_EDIT)
  @ApiProblemResponse(404, `${OUT} Also a missing tag.`)
  async removeTag(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('tagId') tagId: string,
  ): Promise<void> {
    scopeAccessOf(req, 'customer.edit');
    await guarded(this.defs.setTag(actorOf(req), id, tagId, false, auditContextOf(req)));
  }
}
