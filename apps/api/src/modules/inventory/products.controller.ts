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
import { ProductsService } from './products.service.js';

class ProductUnitBodyDto {
  @ApiProperty({ minLength: 1, maxLength: 20 }) name!: string;
  @ApiProperty({
    type: String,
    pattern: '^\\d+(?:\\.\\d{1,6})?$',
    description: 'Positive numeric(14,6), as a decimal string.',
  })
  factor!: string;
}
class ProductUnitDto extends ProductUnitBodyDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
}
class CreateProductBodyDto {
  @ApiProperty({ minLength: 1, maxLength: 40 }) code!: string;
  @ApiProperty({ minLength: 1, maxLength: 200 }) name!: string;
  @ApiProperty({ type: String, required: false, maxLength: 60 }) category?: string;
  @ApiProperty({ enum: shared.PRODUCT_KIND_CODES }) kind!: shared.Product['kind'];
  @ApiProperty({ minLength: 1, maxLength: 20 }) baseUnit!: string;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: 2147483647,
    nullable: true,
    required: false,
  })
  salePriceVnd?: number | null;
  @ApiProperty({ type: [ProductUnitBodyDto], maxItems: shared.PRODUCT_UNITS_MAX, required: false })
  units?: ProductUnitBodyDto[];
}
class UpdateProductBodyDto extends PartialType(
  PickType(CreateProductBodyDto, ['name', 'baseUnit', 'units'] as const),
) {
  @ApiProperty({ type: 'integer', minimum: 1 }) expectedVersion!: number;
  @ApiProperty({ type: String, required: false, nullable: true, minLength: 1, maxLength: 60 })
  category?: string | null;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: 2147483647,
    nullable: true,
    required: false,
  })
  salePriceVnd?: number | null;
}
class ProductDto
  extends PickType(CreateProductBodyDto, ['code', 'name', 'kind', 'baseUnit'] as const)
  implements shared.Product
{
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, nullable: true, maxLength: 60 }) category!: string | null;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: 2147483647,
    nullable: true,
    required: false,
    description: 'Present only for inventory.manage holders',
  })
  salePriceVnd?: number | null;
  @ApiProperty({ type: [ProductUnitDto] }) units!: ProductUnitDto[];
  @ApiProperty({
    type: String,
    nullable: true,
    format: 'uri',
    description: 'Short-lived signed read URL of the image; null without an image.',
  })
  imageUrl!: string | null;
  @ApiProperty() hasImage!: boolean;
  @ApiProperty({ enum: ['active', 'archived'] }) status!: shared.Product['status'];
  @ApiProperty({ type: String, nullable: true, format: 'date-time' }) archivedAt!: string | null;
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
}
class ProductPageDto {
  @ApiProperty({ type: [ProductDto] }) items!: ProductDto[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0', io: 'input' }) as unknown as SchemaObject;
const ID = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const DENIED =
  'PERMISSION_DENIED or INVENTORY_DISABLED; catalogue writes require inventory.manage all.';

@ApiTags('inventory')
@Controller('inventory/products')
export class ProductsController {
  constructor(@Inject(ProductsService) private readonly svc: ProductsService) {}
  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listProducts' })
  @ApiQuery({
    name: 'status',
    required: false,
    schema: { type: 'string', enum: ['active', 'archived', 'all'], default: 'active' },
  })
  @ApiQuery({ name: 'kind', required: false, enum: shared.PRODUCT_KIND_CODES })
  @ApiQuery({ name: 'q', required: false, type: String })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 50, default: 50 },
  })
  @ApiOkResponse({ type: ProductPageDto })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid filters, limit or cursor.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  list(@Req() req: Request, @Query() query: unknown) {
    return guarded(this.svc.list(actorOf(req), query));
  }

  // Before `@Get(':id')`, so `image-uploads` is never read as an id.
  @Post('image-uploads')
  @HttpCode(200)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createProductImageUpload' })
  @ApiBody({ schema: schema(shared.catalogImageUploadRequestSchema) })
  @ApiOkResponse({ schema: schema(shared.portalAssetUploadSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid body.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  createImageUpload(@Req() req: Request) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.createImageUpload(actorOf(req), req.body as unknown));
  }
  @Post(':id/image')
  @HttpCode(200)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'associateProductImage' })
  @ApiParam(ID)
  @ApiBody({ schema: schema(shared.productImageAssociateSchema) })
  @ApiOkResponse({ type: ProductDto })
  @ApiProblemResponse(
    400,
    "BAD_REQUEST: invalid body; or PRODUCT_IMAGE_INVALID for an upload key that is not this tenant's.",
  )
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing or foreign product.')
  @ApiProblemResponse(
    409,
    'VERSION_CONFLICT, PRODUCT_ARCHIVED, or PRODUCT_IMAGE_NOT_UPLOADED (nothing under the upload key).',
  )
  @ApiProblemResponse(422, 'PRODUCT_IMAGE_INVALID: not a usable image (type, size, 600 x 400).')
  associateImage(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(
      this.svc.associateImage(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }
  @Post(':id/image/remove')
  @HttpCode(200)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'removeProductImage' })
  @ApiParam(ID)
  @ApiBody({ schema: schema(shared.productImageRemoveSchema) })
  @ApiOkResponse({ type: ProductDto })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid body.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing or foreign product.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT or PRODUCT_ARCHIVED.')
  removeImage(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(
      this.svc.removeImage(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }

  @Get(':id')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getProduct' })
  @ApiParam(ID)
  @ApiOkResponse({ type: ProductDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing or foreign product.')
  get(@Req() req: Request, @Param('id') id: string) {
    return guarded(this.svc.get(actorOf(req), id));
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createProduct' })
  @ApiBody({ type: CreateProductBodyDto })
  @ApiCreatedResponse({ type: ProductDto })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid body.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(409, 'PRODUCT_CODE_TAKEN.')
  @ApiProblemResponse(422, 'UNIT_NAME_DUPLICATE or SALE_PRICE_CONSUMABLE.')
  create(@Req() req: Request) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.create(actorOf(req), req.body as unknown, auditContextOf(req)));
  }
  @Patch(':id')
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'updateProduct' })
  @ApiParam(ID)
  @ApiBody({ type: UpdateProductBodyDto })
  @ApiOkResponse({ type: ProductDto })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid body; code and kind are immutable.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing or foreign product.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT.')
  @ApiProblemResponse(422, 'UNIT_NAME_DUPLICATE or SALE_PRICE_CONSUMABLE.')
  update(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.update(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }
  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'archiveProduct' })
  @ApiParam(ID)
  @ApiOkResponse({ type: ProductDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing or foreign product.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT.')
  archive(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.setArchived(actorOf(req), id, true, auditContextOf(req)));
  }
  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'restoreProduct' })
  @ApiParam(ID)
  @ApiOkResponse({ type: ProductDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing or foreign product.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT.')
  restore(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.setArchived(actorOf(req), id, false, auditContextOf(req)));
  }
}
