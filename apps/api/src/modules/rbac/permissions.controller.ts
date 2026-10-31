// GET /api/permissions (S1-14b; US-TEN-15): the permission catalogue for the role editor. Static
// (no tenant data), but gated by role.manage like the role routes it serves.
import { Controller, Get, Header } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { permissionCatalogueResponse, permissionCatalogueResponseSchema } from '@spamkt/shared';
import type { PermissionCatalogueResponse } from '@spamkt/shared';
import { RequirePermission } from '../../platform/security/route-access.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { PermissionCatalogueDto } from './roles.dto.js';

@ApiTags('roles')
@Controller('permissions')
export class PermissionsController {
  @Get()
  @RequirePermission('role.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listPermissions',
    summary:
      'The permission catalogue: modules, scopes, sensitivity, owner-only, phase, i18n keys.',
  })
  @ApiOkResponse({ type: PermissionCatalogueDto })
  @ApiProblemResponse(403, 'Missing role.manage (PERMISSION_DENIED).')
  list(): PermissionCatalogueResponse {
    return permissionCatalogueResponseSchema.parse(permissionCatalogueResponse());
  }
}
