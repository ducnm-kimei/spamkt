// S34-01b; US-CUS-21; permissions.md §7.1 item 2i; CLAUDE.md invariants 2, 5, 6, 7. Staff see which
// Zalo accounts reach a customer and open the 1-1 conversation from the profile. The guard is
// customer.view because the record is the customer; the service also requires chat.send. Any miss
// is the same 404. A Zalo uid is never returned nor accepted; no-store.
import { Controller, Get, Header, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  CUSTOMER_OUTREACH_ERROR_CODES,
  CUSTOMER_ZALO_ACCOUNTS_MAX,
  CUSTOMER_ZALO_REACH,
  type CustomerZaloAccount,
  type CustomerZaloAccountList,
  type OpenCustomerConversationBody,
  type OpenCustomerConversationResult,
} from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { actorOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { OutreachService } from './outreach.service.js';

export class CustomerZaloAccountDto implements CustomerZaloAccount {
  @ApiProperty({ format: 'uuid' }) channelAccountId!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Account name, phones masked.' })
  displayName!: string | null;
  @ApiProperty({
    enum: [...CUSTOMER_ZALO_REACH],
    description:
      'conversation: a 1-1 thread exists; known: only the Zalo identity is known; unknown: neither.',
  })
  reach!: CustomerZaloAccount['reach'];
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) conversationId!: string | null;
  @ApiProperty({ description: 'The account needs a new QR scan before it can send.' })
  needsReconnect!: boolean;
}
export class CustomerZaloAccountListDto implements CustomerZaloAccountList {
  @ApiProperty({ type: [CustomerZaloAccountDto], maxItems: CUSTOMER_ZALO_ACCOUNTS_MAX })
  items!: CustomerZaloAccountDto[];
}
export class OpenCustomerConversationBodyDto implements OpenCustomerConversationBody {
  @ApiProperty({ format: 'uuid' }) channelAccountId!: string;
}
export class OpenCustomerConversationResultDto implements OpenCustomerConversationResult {
  @ApiProperty({ format: 'uuid' }) conversationId!: string;
}
export const OUTREACH_MODELS = {
  CustomerZaloAccountDto,
  CustomerZaloAccountListDto,
  OpenCustomerConversationBodyDto,
  OpenCustomerConversationResultDto,
};

const ID_PARAM = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const FORBIDDEN = 'Missing customer.view or chat.send (PERMISSION_DENIED).';
const NOT_FOUND = `Missing, merged, out of scope or another tenant's customer (${API_ERROR_CODES.NOT_FOUND}, same body).`;
const { ZALO_IDENTITY_UNKNOWN } = CUSTOMER_OUTREACH_ERROR_CODES;

@ApiTags('customers')
@Controller('customers/:id')
export class OutreachController {
  constructor(@Inject(OutreachService) private readonly outreach: OutreachService) {}

  @Get('zalo-accounts')
  @RequirePermission('customer.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listCustomerZaloAccounts',
    summary: 'List the Zalo accounts the caller may message the customer from.',
  })
  @ApiParam(ID_PARAM)
  @ApiOkResponse({ type: CustomerZaloAccountListDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, FORBIDDEN)
  @ApiProblemResponse(404, NOT_FOUND)
  async accounts(@Req() req: Request, @Param('id') id: string): Promise<CustomerZaloAccountList> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.outreach.accounts(actorOf(req), id));
  }

  @Post('conversations')
  @HttpCode(200)
  @RequirePermission('customer.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'openCustomerConversation',
    summary: "Open the customer's 1-1 Zalo conversation on an account.",
    description:
      'Returns the existing 1-1 thread or creates an empty one; sends nothing. The caller becomes the `sale` assignee when the customer has none and their queue reach covers the account.',
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: OpenCustomerConversationBodyDto })
  @ApiOkResponse({ type: OpenCustomerConversationResultDto })
  @ApiProblemResponse(400, `Invalid body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, FORBIDDEN)
  @ApiProblemResponse(404, `${NOT_FOUND} Also an account the caller may not message them from.`)
  @ApiProblemResponse(
    409,
    `No Zalo identity of the customer on this account (${ZALO_IDENTITY_UNKNOWN}); a new thread on an account that needs a new QR scan (CHANNEL_ACCOUNT_DISCONNECTED); a removed account (CHANNEL_ACCOUNT_REMOVED).`,
  )
  async open(
    @Req() req: Request,
    @Param('id') id: string,
  ): Promise<OpenCustomerConversationResult> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.outreach.open(actorOf(req), id, req.body as unknown));
  }
}
