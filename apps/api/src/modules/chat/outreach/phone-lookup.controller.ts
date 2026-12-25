// S34-02b, S34-02c; US-CUS-22; permissions.md §7.1 item 2j; CLAUDE.md invariants 2, 5, 7. Staff look
// a phone up on Zalo: a customer's, or one typed for a customer still to be added. Confirming the
// code of a lookup links the person found and opens the conversation; it sends nothing. The guard is
// customer.view; the service also requires chat.send, a chat read permission and, for a typed phone,
// customer.edit. No answer ever holds the uid, the globalId or the phone; no-store.
import { Controller, Get, Header, HttpCode, Inject, Post, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  type ConfirmCustomerZaloLookupResult,
  CUSTOMER_ERROR_CODES,
  CUSTOMER_ZALO_ACCOUNTS_MAX,
  CUSTOMER_OUTREACH_ERROR_CODES,
  CUSTOMER_ZALO_LOOKUP_STATUSES,
  type CustomerZaloLookupAccount,
  type CustomerZaloLookupAccountList,
  type CustomerZaloLookupResult,
} from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { PhoneLookupService } from './phone-lookup.service.js';

export class CustomerZaloLookupBodyDto {
  @ApiProperty({ format: 'uuid' }) channelAccountId!: string;
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Look up a phone of this customer. Exactly one of customerId and phone.',
  })
  customerId?: string;
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'With customerId only: which of their phones; the oldest when absent.',
  })
  phoneIdentityId?: string;
  @ApiPropertyOptional({
    minLength: 1,
    maxLength: 32,
    description: 'A phone as typed, of nobody in the CRM yet. Exactly one of customerId and phone.',
  })
  phone?: string;
}
export class CustomerZaloLookupResultDto implements CustomerZaloLookupResult {
  @ApiProperty({
    enum: [...CUSTOMER_ZALO_LOOKUP_STATUSES],
    description:
      'found: the other fields are set; known: the customer is already reachable on the account, open the conversation instead; every other status: nothing to confirm.',
  })
  status!: CustomerZaloLookupResult['status'];
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Code only the caller can confirm with.',
  })
  lookupId!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  expiresAt!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Zalo name, phones masked.' })
  displayName!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'A short-lived signed link or an inline WebP image.',
  })
  avatarUrl!: string | null;
}
export class ConfirmCustomerZaloLookupBodyDto {
  @ApiProperty({
    pattern: '^[A-Za-z0-9_-]{43}$',
    description: "The lookupId of the caller's own lookup, valid for 10 minutes.",
  })
  lookupId!: string;
  @ApiPropertyOptional({
    minLength: 1,
    maxLength: 200,
    description: 'Name of the customer to create; unused when the customer already exists.',
  })
  fullName?: string;
}
export class ConfirmCustomerZaloLookupResultDto implements ConfirmCustomerZaloLookupResult {
  @ApiProperty({ format: 'uuid' }) conversationId!: string;
  @ApiProperty({ format: 'uuid' }) customerId!: string;
  @ApiProperty({ description: 'A new customer was created by this request.' }) created!: boolean;
}
export class CustomerZaloLookupAccountDto implements CustomerZaloLookupAccount {
  @ApiProperty({ format: 'uuid' }) channelAccountId!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Account name, phones masked.' })
  displayName!: string | null;
  @ApiProperty({ description: 'The account needs a new QR scan before it can send.' })
  needsReconnect!: boolean;
}
export class CustomerZaloLookupAccountListDto implements CustomerZaloLookupAccountList {
  @ApiProperty({ type: [CustomerZaloLookupAccountDto], maxItems: CUSTOMER_ZALO_ACCOUNTS_MAX })
  items!: CustomerZaloLookupAccountDto[];
}
export const PHONE_LOOKUP_MODELS = {
  CustomerZaloLookupAccountDto,
  CustomerZaloLookupAccountListDto,
  CustomerZaloLookupBodyDto,
  CustomerZaloLookupResultDto,
  ConfirmCustomerZaloLookupBodyDto,
  ConfirmCustomerZaloLookupResultDto,
};

const { PHONE_EXISTS } = CUSTOMER_ERROR_CODES;
const { CUSTOMER_PHONE_MISSING, ZALO_IDENTITY_CONFLICT, ZALO_LOOKUP_EXPIRED } =
  CUSTOMER_OUTREACH_ERROR_CODES;

@ApiTags('customers')
@Controller('customers/zalo-lookups')
export class PhoneLookupController {
  constructor(@Inject(PhoneLookupService) private readonly lookups: PhoneLookupService) {}

  @Get('accounts')
  @RequirePermission('customer.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listZaloLookupAccounts',
    summary: 'List the Zalo accounts a typed phone may be looked up on.',
    description: 'Read only: spends no lookup and writes nothing.',
  })
  @ApiOkResponse({ type: CustomerZaloLookupAccountListDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    'Missing customer.view, customer.edit, chat.send or a chat read permission (PERMISSION_DENIED).',
  )
  async accounts(@Req() req: Request): Promise<CustomerZaloLookupAccountList> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.lookups.accounts(actorOf(req)));
  }

  @Post()
  @HttpCode(200)
  @RequirePermission('customer.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'lookupCustomerZalo',
    summary: 'Look a phone up on Zalo from one of the spa accounts.',
    description:
      "Spends one of the account's hourly lookups unless the same phone was just not found. Sends and creates nothing; each lookup writes one customer.zalo_lookup audit row.",
  })
  @ApiBody({ type: CustomerZaloLookupBodyDto })
  @ApiOkResponse({ type: CustomerZaloLookupResultDto })
  @ApiProblemResponse(400, `Invalid body or phone (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    'Missing customer.view, chat.send or a chat read permission; for a typed phone also customer.edit (PERMISSION_DENIED).',
  )
  @ApiProblemResponse(
    404,
    `Missing, merged, out of scope or another tenant's customer or phone, or an account the caller may not message from (${API_ERROR_CODES.NOT_FOUND}, same body).`,
  )
  @ApiProblemResponse(
    409,
    `The typed phone belongs to a customer (${PHONE_EXISTS}, no id); the customer has no phone (${CUSTOMER_PHONE_MISSING}); the account needs a new QR scan (CHANNEL_ACCOUNT_DISCONNECTED) or was removed (CHANNEL_ACCOUNT_REMOVED).`,
  )
  async lookup(@Req() req: Request): Promise<CustomerZaloLookupResult> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.lookups.lookup(actorOf(req), req.body as unknown, auditContextOf(req)));
  }

  @Post('confirm')
  @HttpCode(200)
  @RequirePermission('customer.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'confirmCustomerZaloLookup',
    summary: 'Link the person a lookup found and open their conversation.',
    description:
      'In one transaction: links the Zalo person to the looked-up customer, or creates the customer of a typed phone with the caller as sale, then opens the 1-1 conversation. Sends nothing. Confirming again gives the same conversation; each confirm writes one customer.zalo_link audit row.',
  })
  @ApiBody({ type: ConfirmCustomerZaloLookupBodyDto })
  @ApiOkResponse({ type: ConfirmCustomerZaloLookupResultDto })
  @ApiProblemResponse(400, `Invalid body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    'Missing customer.view, chat.send or a chat read permission; for a typed phone also customer.edit (PERMISSION_DENIED).',
  )
  @ApiProblemResponse(
    404,
    `An unknown code or one of another user or tenant, or a customer or account now out of the caller's scope (${API_ERROR_CODES.NOT_FOUND}, same body).`,
  )
  @ApiProblemResponse(
    409,
    `The lookup is too old or the phone changed hands (${ZALO_LOOKUP_EXPIRED}); the Zalo person belongs to another customer (${ZALO_IDENTITY_CONFLICT}); the typed phone or the person belongs to a customer the caller may not edit (${PHONE_EXISTS}, no id); the account needs a new QR scan (CHANNEL_ACCOUNT_DISCONNECTED) or was removed (CHANNEL_ACCOUNT_REMOVED).`,
  )
  async confirm(@Req() req: Request): Promise<ConfirmCustomerZaloLookupResult> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.lookups.confirm(actorOf(req), req.body as unknown, auditContextOf(req)));
  }
}
