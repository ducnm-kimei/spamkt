// OpenAPI generation (make gen): built offline from the real application, deterministic, and in
// step with the runtime Problem (toProblem) and the shared zod contracts of @spamkt/shared.
// No network: every connection, listener or fetch attempted during generation fails the test.
import { readFileSync } from 'node:fs';
import { Server, Socket } from 'node:net';
import 'reflect-metadata';
import {
  Controller,
  Delete,
  Get,
  HttpException,
  Injectable,
  Module,
  type OnApplicationShutdown,
  Post,
} from '@nestjs/common';
import { NestApplication, NestFactory } from '@nestjs/core';
import {
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  type ApiPropertyOptions,
  SwaggerModule,
} from '@nestjs/swagger';
import type { OpenAPIObject } from '@nestjs/swagger';
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@spamkt/logger';
import {
  channelAccountSchema,
  channelAccountListSchema,
  channelAccountCreateRequestSchema,
  channelAccountRescanRequestSchema,
  channelAccountQrImageSchema,
  channelAccountQrSchema,
  accessTokenResponseSchema,
  devPushSubscribeRequestSchema,
  devPushSubscribeResponseSchema,
  devPushTestRequestSchema,
  devPushTestResponseSchema,
  errorCodeForStatus,
  credentialLinkResponseSchema,
  credentialTokenConsumeRequestSchema,
  otpResendRequestSchema,
  otpVerifyRequestSchema,
  loginRequestSchema,
  passwordChangeRequestSchema,
  meResponseSchema,
  channelStateCountsSchema,
  platformChannelHealthAccountSchema,
  platformChannelHealthListSchema,
  platformChannelHealthOverviewSchema,
  platformChannelHealthTenantDetailSchema,
  platformChannelHealthTenantSchema,
  platformAccessTokenResponseSchema,
  platformLoginRequestSchema,
  platformPlanListResponseSchema,
  platformPlanSchema,
  platformTenantCreateRequestSchema,
  platformTenantCreateResponseSchema,
  platformTenantDetailSchema,
  platformTenantListResponseSchema,
  platformTenantSummarySchema,
  subscriptionChangeRequestSchema,
  subscriptionChangeResponseSchema,
  tenantDomainRequestSchema,
  tenantDomainSchema,
  tenantSubscriptionSchema,
  tenantSuspendRequestSchema,
  PROBLEM_CONTENT_TYPE,
  problemSchema,
  scopeSchema,
  STAFF_NAME_MAX_LENGTH,
  staffAssignmentSchema,
  staffAssignmentsReplaceRequestSchema,
  staffCreateRequestSchema,
  staffCreateResponseSchema,
  staffUpdateRequestSchema,
  auditLogEntrySchema,
  auditLogListResponseSchema,
  staffListResponseSchema,
  staffMembershipSchema,
  staffSchema,
  STAFF_PAGE_LIMIT_MAX,
  STAFF_STATUSES,
  tenantProfileResponseSchema,
  tenantSubscriptionResponseSchema,
  permissionCatalogueResponseSchema,
  permissionCatalogueEntrySchema,
  roleSummarySchema,
  roleSchema,
  auditPermissionGrantSchema,
  roleCreateRequestSchema,
  roleUpdateRequestSchema,
  roleListResponseSchema,
} from '@spamkt/shared';
import type { z } from 'zod';
import { DEV_MASTER_KEY } from '../src/platform/config/crypto.js';
import { CREDENTIAL_TOKEN_MODELS } from '../src/modules/auth/credential-token.controller.js';
import { PASSWORD_CHANGE_MODELS } from '../src/modules/auth/password-change.controller.js';
import { AUTH_MODELS } from '../src/modules/auth/auth.controller.js';
import { OTP_MODELS } from '../src/modules/auth/otp.controller.js';
import { ME_MODELS } from '../src/modules/rbac/me.controller.js';
import { TENANT_MODELS } from '../src/modules/tenant/tenant.controller.js';
import { ROLE_MODELS } from '../src/modules/rbac/roles.dto.js';
import { CHANNEL_ACCOUNT_MODELS } from '../src/modules/channel/channel-account.controller.js';
import { CHANNEL_HEALTH_MODELS } from '../src/modules/channel/channel-health.controller.js';
import { INBOX_MODELS } from '../src/modules/chat/inbox.dto.js';
import { ASSIGNEE_MODELS } from '../src/modules/chat/assignees/assignees.controller.js';
import { OUTREACH_MODELS } from '../src/modules/chat/outreach/outreach.controller.js';
import { PHONE_LOOKUP_MODELS } from '../src/modules/chat/outreach/phone-lookup.controller.js';
import { NOTE_MODELS } from '../src/modules/chat/notes/notes.controller.js';
import { CLINICAL_MODELS } from '../src/modules/customer/clinical/clinical.controller.js';
import { CUSTOMER_MODELS } from '../src/modules/customer/customer.controller.js';
import { CUSTOMER_PACKAGE_MODELS } from '../src/modules/customer/packages/customer-package.controller.js';
import { BRANCH_ORDER_MODELS } from '../src/modules/customer/billing/branch-orders.controller.js';
import { CUSTOMER_BALANCE_ADJUSTMENT_MODELS } from '../src/modules/customer/billing/customer-balance-adjustment.controller.js';
import { CUSTOMER_BILLING_MODELS } from '../src/modules/customer/billing/customer-billing.controller.js';
import { BOOKING_SERVICE_MODELS } from '../src/modules/booking/services.controller.js';
import { APPOINTMENT_MODELS } from '../src/modules/booking/appointments.controller.js';
import { CUSTOMER_DEFINITION_MODELS } from '../src/modules/customer/definitions.controller.js';
import { RECALLED_MODELS } from '../src/modules/chat/recalled/recalled.controller.js';
import { NOTIFICATION_MODELS } from '../src/modules/chat/notifications/notifications.controller.js';
import { QUICK_REPLY_MODELS } from '../src/modules/chat/quick-replies/quick-replies.controller.js';
import { OUTBOUND_MODELS } from '../src/modules/chat/send/outbound.controller.js';
import { BRANCH_MODELS } from '../src/modules/branch/branch.controller.js';
import { REPORT_MODELS } from '../src/modules/report/report.controller.js';
import { BILLING_REPORT_MODELS } from '../src/modules/report/billing-report.controller.js';
import { AUDIT_LOG_MODELS } from '../src/modules/audit/audit-log.dto.js';
import { STAFF_MODELS } from '../src/modules/user/staff.dto.js';
import { SESSION_MODELS } from '../src/modules/auth/me-sessions.controller.js';
import { PLATFORM_AUTH_MODELS } from '../src/modules/platform/auth/platform-auth.controller.js';
import { PLATFORM_CHANNEL_HEALTH_MODELS } from '../src/modules/platform/channel-health/channel-health.controller.js';
import { PLATFORM_TENANT_MODELS } from '../src/modules/platform/tenants/tenants.controller.js';
import { PUSH_MODELS } from '../src/modules/push/push.module.js';
import {
  pushSubscribeRequestSchema,
  pushDeviceSchema,
  pushDeviceListSchema,
  pushOpenedRequestSchema,
  pushTestRequestSchema,
  pushTestResponseSchema,
  notificationSettingsSchema,
  PUSH_DISABLEABLE_KINDS,
  PUSH_SETTING_KINDS,
} from '@spamkt/shared';
import { DEV_PUSH_MODELS } from '../src/modules/push/dev-push.module.js';
import { DbAccessError } from '../src/platform/db/index.js';
import { AppException, ProblemFilter, toProblem } from '../src/platform/errors/problem.filter.js';
import {
  AUTH_RESPONSES,
  BEARER_SCHEME,
  createOpenApiDocument,
  OPENAPI_ENV,
  OPENAPI_INFO,
  permissionResponses,
  SAME_ORIGIN_RESPONSES,
  serializeOpenApi,
  TENANT_RESPONSES,
} from '../src/platform/openapi/document.js';
import { ApiProblemResponse, RETRY_AFTER_HEADER } from '../src/platform/openapi/dto.js';
import { Authenticated, Public, RequirePermission } from '../src/platform/security/route-access.js';
import { SameOriginExempt } from '../src/platform/security/same-origin.guard.js';
import { spyPoolErrorListener } from './support/db.js';

type Schema = {
  type?: string;
  enum?: unknown[];
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  nullable?: boolean;
  properties?: Record<string, Schema>;
  required?: string[];
  $ref?: string;
};

const schemaOf = (doc: OpenAPIObject, name: string) =>
  doc.components?.schemas?.[name] as Schema | undefined;

/** Every way the process could reach a dependency or expose a port, made to throw (Postgres and
 * Redis clients connect through net.Socket). */
function forbidNetwork() {
  const refuse = (what: string) => () => {
    throw new Error(`OpenAPI generation must stay offline: ${what}`);
  };
  return [
    vi.spyOn(Socket.prototype, 'connect').mockImplementation(refuse('socket connect')),
    vi.spyOn(Server.prototype, 'listen').mockImplementation(refuse('listen')),
    vi.spyOn(globalThis, 'fetch').mockImplementation(refuse('fetch')),
    vi.spyOn(NestApplication.prototype, 'init'),
    vi.spyOn(NestApplication.prototype, 'listen'),
  ];
}

/** Records the application shutdown, i.e. app.close(). */
const closed = vi.fn();
@Injectable()
class ShutdownProbe implements OnApplicationShutdown {
  onApplicationShutdown(): void {
    closed();
  }
}
@Module({ providers: [ShutdownProbe] })
class ShutdownProbeModule {}

/** A test-only decorated DTO and controller, given to the real document factory. */
function widgetModule(property: string, options: ApiPropertyOptions) {
  class TestWidgetDto {}
  ApiProperty(options)(TestWidgetDto.prototype, property);
  @Controller('test-widget')
  class TestWidgetController {
    @Get()
    @ApiOperation({ operationId: 'getTestWidget' })
    @ApiOkResponse({ type: TestWidgetDto, description: 'Widget.' })
    get(): TestWidgetDto {
      return {};
    }
  }
  @Module({ controllers: [TestWidgetController] })
  class TestWidgetModule {}
  return TestWidgetModule;
}

describe('OpenAPI generation', () => {
  let spies: ReturnType<typeof forbidNetwork>;
  let pool: ReturnType<typeof spyPoolErrorListener>;
  beforeEach(() => {
    closed.mockClear();
    spies = forbidNetwork();
    pool = spyPoolErrorListener();
  });
  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    pool.restore();
  });
  const calls = () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);

  it('builds the document without listening, initializing or touching DB, Redis or the network', async () => {
    const doc = await createOpenApiDocument([ShutdownProbeModule]);
    expect(Object.keys(doc.paths).sort()).toEqual([
      '/appointments', // S4-07a
      '/appointments/affected',
      '/appointments/availability',
      '/appointments/pending-count',
      '/appointments/{id}',
      '/appointments/{id}/ack', // S5-09a
      '/appointments/{id}/cancel',
      '/appointments/{id}/check-in',
      '/appointments/{id}/complete',
      '/appointments/{id}/confirm',
      '/appointments/{id}/no-show',
      '/appointments/{id}/propose',
      '/appointments/{id}/reject',
      '/appointments/{id}/start',
      '/audit-logs', // S1-23a
      '/auth/credential-token/consume', // S1-10e
      '/auth/login',
      '/auth/logout',
      '/auth/otp/resend', // S1-11e
      '/auth/otp/verify',
      '/auth/refresh',
      '/branches', // S1-12c
      '/branches/{branchId}/booking-settings', // S4-05d2
      '/branches/{branchId}/booking-settings/checklist', // S16-03a
      '/branches/{branchId}/booking-settings/shift-coverage', // S5-05c
      '/branches/{branchId}/resources', // S4-05d
      '/branches/{branchId}/resources/bulk', // S16-09a
      '/branches/{branchId}/resources/{resourceId}',
      '/branches/{branchId}/services', // S4-05c
      '/branches/{branchId}/services/{serviceId}',
      '/branches/{branchId}/shift-swaps', // S5-06c
      '/branches/{branchId}/shift-swaps/{id}',
      '/branches/{branchId}/shift-swaps/{id}/approve',
      '/branches/{branchId}/shift-swaps/{id}/cancel',
      '/branches/{branchId}/shift-swaps/{id}/reject',
      '/branches/{branchId}/shift-templates', // S5-05a
      '/branches/{branchId}/shift-templates/suggested',
      '/branches/{branchId}/shift-templates/{id}',
      '/branches/{branchId}/shifts', // S5-05b
      '/branches/{branchId}/shifts/bulk',
      '/branches/{branchId}/shifts/copy-week',
      '/branches/{branchId}/shifts/{userId}/{workDate}',
      '/branches/{branchId}/staff-skills', // S4-05e
      '/branches/{branchId}/staff-skills/{userId}',
      '/branches/{branchId}/time-off', // S5-06a
      '/branches/{branchId}/time-off/{id}', // S5-06b
      '/branches/{branchId}/time-off/{id}/approve',
      '/branches/{branchId}/time-off/{id}/cancel',
      '/branches/{branchId}/time-off/{id}/reject',
      '/branches/{id}', // S1-12c
      '/branches/{id}/archive', // S1-12d
      '/brand/icon/{name}', // S23-02c
      '/brand/info',
      '/calls', // S36-02c
      '/calls/duty', // S36-05c
      '/calls/{id}/accept',
      '/calls/{id}/callback',
      '/calls/{id}/callback/done',
      '/calls/{id}/end',
      '/campaigns', // S6
      '/campaigns/eligibility-preview', // S7-06g
      '/campaigns/images', // US-CMP-26
      '/campaigns/{id}',
      '/campaigns/{id}/approve',
      '/campaigns/{id}/cancel',
      '/campaigns/{id}/enrollments',
      '/campaigns/{id}/history',
      '/campaigns/{id}/image',
      '/campaigns/{id}/pause',
      '/campaigns/{id}/recipients',
      '/campaigns/{id}/reject',
      '/campaigns/{id}/replies',
      '/campaigns/{id}/report', // S7-11a
      '/campaigns/{id}/resume',
      '/campaigns/{id}/schedule',
      '/campaigns/{id}/submit',
      '/channel-accounts',
      '/channel-accounts/branch-links', // S15-03b
      '/channel-accounts/branch-links/{id}',
      '/channel-accounts/health',
      '/channel-accounts/status',
      '/channel-accounts/{id}',
      '/channel-accounts/{id}/qr',
      '/channel-accounts/{id}/rescan',
      '/channel-accounts/{id}/sync-messages',
      '/conversations', // S2-13b
      '/conversations/counts',
      '/conversations/{id}',
      '/conversations/{id}/assignees', // S3-06b
      '/conversations/{id}/assignees/candidates', // S3-17b
      '/conversations/{id}/assignees/{userId}',
      '/conversations/{id}/assignees/{userId}/transfer',
      '/conversations/{id}/booking-link',
      '/conversations/{id}/booking-link/branches',
      '/conversations/{id}/done', // S2-13c
      '/conversations/{id}/images',
      '/conversations/{id}/mentionable', // S3-07b
      '/conversations/{id}/messages',
      '/conversations/{id}/messages/{messageId}/recalled-content', // S3-09b
      '/conversations/{id}/notes', // S3-07a
      '/conversations/{id}/notes/{noteId}',
      '/conversations/{id}/portal-code', // S24-03a3
      '/conversations/{id}/quick-replies', // S3-08c
      '/conversations/{id}/read',
      '/customer-fields', // S3-10c
      '/customer-fields/{id}',
      '/customer-package-templates', // S25-07
      '/customer-tags', // S3-10c
      '/customer-tags/{id}',
      '/customers', // S3-10a
      '/customers/duplicates', // S3-11f
      '/customers/exports', // S7-15c
      '/customers/exports/{id}',
      '/customers/exports/{id}/download',
      '/customers/imports', // S7-14c/d
      '/customers/imports/template',
      '/customers/imports/{id}',
      '/customers/imports/{id}/confirm',
      '/customers/lookup', // S18-07a
      '/customers/match-imports',
      '/customers/match-imports/template',
      '/customers/match-imports/{id}',
      '/customers/match-imports/{id}/confirm',
      '/customers/match-imports/{id}/rows',
      '/customers/match-imports/{id}/rows/download',
      '/customers/match-imports/{id}/rows/{row}/decision',
      '/customers/match-imports/{id}/segment',
      '/customers/zalo-lookups', // S34-02b
      '/customers/zalo-lookups/accounts', // S34-03a
      '/customers/zalo-lookups/confirm', // S34-02c
      '/customers/{id}', // S3-10b
      '/customers/{id}/appointments', // S4-07c
      '/customers/{id}/balance-adjustments', // S33-04a
      '/customers/{id}/balance-adjustments/{gid}/void',
      '/customers/{id}/billing', // S20-01a
      '/customers/{id}/clinical', // S3-12e
      '/customers/{id}/clinical/notes',
      '/customers/{id}/clinical/photos', // S3-12h
      '/customers/{id}/clinical/photos/uploads',
      '/customers/{id}/clinical/photos/{photoId}',
      '/customers/{id}/clinical/photos/{photoId}/url',
      '/customers/{id}/clinical/profile', // S3-12f
      '/customers/{id}/clinical/sessions/{appointmentId}/metrics', // S13-03b
      '/customers/{id}/clinical/visibility',
      '/customers/{id}/consents', // S3-12d
      '/customers/{id}/conversations', // S34-01b
      '/customers/{id}/merge', // S3-11e
      '/customers/{id}/opt-in', // S6
      '/customers/{id}/opt-out',
      '/customers/{id}/orders', // S19-03b
      '/customers/{id}/orders/{oid}/cancel',
      '/customers/{id}/orders/{oid}/returns', // S33-03c
      '/customers/{id}/package-sales', // S20-03b
      '/customers/{id}/packages', // S13-01b
      '/customers/{id}/packages/{pid}',
      '/customers/{id}/packages/{pid}/cancel',
      '/customers/{id}/packages/{pid}/conversions/{uid}/reverse', // S33-01b
      '/customers/{id}/packages/{pid}/convert',
      '/customers/{id}/packages/{pid}/usages', // S13-01c
      '/customers/{id}/packages/{pid}/usages/{uid}/reverse',
      '/customers/{id}/payments', // S19-04b
      '/customers/{id}/payments/{pid}/reverse',
      '/customers/{id}/phone/reveal',
      '/customers/{id}/phones', // S3-11b
      '/customers/{id}/phones/{identityId}',
      '/customers/{id}/portal', // S11-06a
      '/customers/{id}/portal/code',
      '/customers/{id}/portal/code/{codeId}/reveal',
      '/customers/{id}/portal/revoke',
      '/customers/{id}/tags/{tagId}', // S3-10c
      '/customers/{id}/timeline', // S3-13a
      '/customers/{id}/walk-in', // S30-02a
      '/customers/{id}/zalo-accounts', // S34-01b
      '/dashboard', // S5-11b
      '/dev/push/subscribe', // development-only, documented with an inert config (S0-11c)
      '/dev/push/test',
      '/healthz',
      '/inventory/alerts',
      '/inventory/appointments/availability',
      '/inventory/appointments/{appointmentId}/consumption',
      '/inventory/appointments/{appointmentId}/consumption-options',
      '/inventory/appointments/{appointmentId}/deduction',
      '/inventory/balances',
      '/inventory/documents',
      '/inventory/documents/{id}',
      '/inventory/documents/{id}/reversal',
      '/inventory/min-levels',
      '/inventory/movements',
      '/inventory/pending-issues',
      '/inventory/pending-issues/{id}/dismiss',
      '/inventory/pending-issues/{id}/retry',
      // S25-04
      '/inventory/product-imports',
      '/inventory/product-imports/template',
      '/inventory/product-imports/{id}',
      '/inventory/product-imports/{id}/confirm',
      '/inventory/products',
      '/inventory/products/image-uploads', // S28-02b
      '/inventory/products/{id}',
      '/inventory/products/{id}/archive',
      '/inventory/products/{id}/image',
      '/inventory/products/{id}/image/remove',
      '/inventory/products/{id}/restore',
      '/inventory/purchase-orders',
      '/inventory/purchase-orders/{id}',
      '/inventory/purchase-orders/{id}/approve',
      '/inventory/purchase-orders/{id}/cancel',
      '/inventory/purchase-orders/{id}/close',
      '/inventory/purchase-orders/{id}/receipt-lot',
      '/inventory/purchase-orders/{id}/receipts',
      '/inventory/services',
      '/inventory/services/{serviceId}/norms',
      '/inventory/settings',
      '/inventory/suppliers',
      '/inventory/suppliers/{id}',
      '/inventory/suppliers/{id}/archive',
      '/inventory/suppliers/{id}/restore',
      '/inventory/warehouses',
      '/inventory/warehouses/{id}',
      '/inventory/warehouses/{id}/archive',
      '/inventory/warehouses/{id}/default',
      '/inventory/warehouses/{id}/restore',
      '/me', // S1-08i
      '/me/password', // S1-09h
      '/me/schedule',
      '/me/sessions', // S1-09e
      '/me/sessions/{id}',
      '/me/today', // S5-09b
      '/messages/{id}/retry', // S2-14a
      '/notifications', // S3-07c
      '/notifications/read',
      '/orders', // S25-05a
      '/permissions', // S1-14b
      '/platform/auth/login',
      '/platform/auth/logout',
      '/platform/auth/refresh',
      '/platform/channel-health', // S2-18c
      '/platform/channel-health/tenants/{id}',
      '/platform/plans', // S1-16l
      '/platform/tenants',
      '/platform/tenants/{id}',
      '/platform/tenants/{id}/domains',
      '/platform/tenants/{id}/domains/remove',
      '/platform/tenants/{id}/owner-activation-link',
      '/platform/tenants/{id}/reactivate',
      '/platform/tenants/{id}/subscription',
      '/platform/tenants/{id}/suspend',
      '/portal-settings', // S10
      '/portal-settings/asset-uploads',
      '/portal-settings/assets',
      '/portal-settings/assets/remove',
      '/portal-settings/branches/{branchId}',
      '/portal-settings/packages/{packageId}',
      '/portal-settings/products/{productId}',
      '/portal-settings/services/{serviceId}',
      '/portal/auth/change-password',
      '/portal/auth/login',
      '/portal/auth/logout',
      '/portal/auth/register',
      '/portal/auth/reset',
      '/portal/auth/start',
      '/portal/auth/verify',
      '/portal/me',
      '/portal/me/appointments',
      '/portal/me/appointments/{id}',
      '/portal/me/appointments/{id}/accept-proposal',
      '/portal/me/balance-history', // S33-06e
      '/portal/me/calls', // S36-02c
      '/portal/me/calls/current',
      '/portal/me/calls/{id}',
      '/portal/me/calls/{id}/accept',
      '/portal/me/calls/{id}/end',
      '/portal/me/consents', // S13-04a
      '/portal/me/holds',
      '/portal/me/orders',
      '/portal/me/packages',
      '/portal/me/packages/{id}',
      '/portal/me/packages/{id}/clinical',
      '/portal/me/packages/{id}/sessions',
      '/portal/me/payments',
      '/portal/me/push-subscriptions', // S12-03b
      '/portal/me/treatment-history',
      '/portal/public/branches',
      '/portal/public/branches/{id}',
      '/portal/public/home',
      '/portal/public/manifest',
      '/portal/public/packages',
      '/portal/public/packages/{id}',
      '/portal/public/products',
      '/portal/public/services',
      '/portal/public/services/{id}',
      '/portal/public/slots',
      '/public/booking/{token}',
      '/public/booking/{token}/hold',
      '/public/booking/{token}/proposal/confirm',
      '/public/booking/{token}/requests',
      '/public/booking/{token}/slots',
      '/push/opened', // S3-15e2; US-PUSH-07; brainstorm §3.9; invariants 1, 7, 10.
      '/push/settings',
      '/push/subscriptions',
      '/push/subscriptions/{id}',
      '/push/test', // S3-14b
      '/quick-replies', // S3-08b
      '/quick-replies/{id}',
      '/readyz',
      '/reports/appointments', // S5-11a
      '/reports/campaigns', // S7-11a
      '/reports/customer-balance', // S32-08b
      '/reports/customer-debt', // S19-05b
      '/reports/response-times', // S3-16e
      '/reports/returns-conversions', // S33-06b
      '/reports/revenue', // S19-05a
      '/roles', // S1-14b
      '/roles/{id}',
      '/segments', // S6
      '/segments/preview',
      '/segments/{id}',
      '/service-packages', // S13-08b
      '/service-packages/image-uploads',
      '/service-packages/imports', // S13-08c
      '/service-packages/imports/template',
      '/service-packages/imports/{id}',
      '/service-packages/imports/{id}/confirm',
      '/service-packages/{id}',
      '/service-packages/{id}/image',
      '/service-packages/{id}/image/remove',
      '/services', // S4-05c
      '/services/image-uploads', // S28-02b
      '/services/{id}',
      '/services/{id}/image',
      '/services/{id}/image/remove',
      '/tenant', // S1-12a
      '/tenant/booking', // S4-05f
      '/tenant/campaign', // S6
      '/tenant/login-otp', // S1-11f
      '/tenant/logo', // S1-12f
      '/tenant/logo-upload', // S1-12f
      '/tenant/subscription',
      '/users', // S1-13c
      '/users/{id}', // S1-13c
      '/users/{id}/activation-link', // S1-10e
      '/users/{id}/branch-roles', // S1-13h
      '/users/{id}/disable', // S1-09g
      '/users/{id}/enable',
      '/users/{id}/password-reset-link',
      '/users/{id}/sessions', // S1-09f
      '/users/{id}/sessions/{sessionId}',
      '/users/{id}/unlock',
      '/voucher-options', // S32-06
      '/vouchers', // S32-04
      '/vouchers/{id}',
    ]);
    expect(calls()).toBe(0);
    // The database pool attaches its 'error' listener when created: none was created.
    expect(pool.listener()).toBeUndefined();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('fails visibly when bootstrap opens a connection', async () => {
    @Module({
      providers: [
        { provide: 'EAGER', useFactory: () => new Socket().connect(6379, 'openapi.invalid') },
      ],
    })
    class EagerConnectionModule {}
    await expect(createOpenApiDocument([EagerConnectionModule])).rejects.toThrow(/offline/);
  });

  it('closes the application when scanning fails', async () => {
    const scan = vi.spyOn(SwaggerModule, 'createDocument').mockImplementationOnce(() => {
      throw new Error('scan failed');
    });
    try {
      await expect(createOpenApiDocument([ShutdownProbeModule])).rejects.toThrow('scan failed');
      expect(closed).toHaveBeenCalledTimes(1);
    } finally {
      scan.mockRestore();
    }
  });

  it('scans controllers from the application (no route list): a DTO change changes the schema', async () => {
    const before = await createOpenApiDocument([widgetModule('label', { type: 'string' })]);
    const after = await createOpenApiDocument([widgetModule('count', { type: 'integer' })]);
    expect(before.paths['/test-widget']?.get?.operationId).toBe('getTestWidget');
    expect(schemaOf(before, 'TestWidgetDto')?.properties).toEqual({ label: { type: 'string' } });
    expect(schemaOf(after, 'TestWidgetDto')?.properties).toEqual({ count: { type: 'integer' } });
  });

  it('is deterministic and matches the committed apps/api/openapi.json (run make gen)', async () => {
    const first = serializeOpenApi(await createOpenApiDocument());
    const second = serializeOpenApi(await createOpenApiDocument());
    expect(second).toBe(first);
    const committed: unknown = JSON.parse(
      readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'),
    );
    expect(committed).toEqual(JSON.parse(first));
    expect(first).toContain(`"title": "${OPENAPI_INFO.title}"`);
  });

  it('serializes with sorted keys at every level', () => {
    const text = serializeOpenApi({ b: 1, a: { d: [{ f: 1, e: 2 }], c: 2 } } as never);
    expect(text).toBe(
      '{\n  "a": {\n    "c": 2,\n    "d": [\n      {\n        "e": 2,\n        "f": 1\n      }\n    ]\n  },\n  "b": 1\n}\n',
    );
  });

  it('contains no server URL, secret or generation-only value', async () => {
    const text = serializeOpenApi(await createOpenApiDocument());
    expect(JSON.parse(text)).toMatchObject({ servers: [] });
    for (const value of [DEV_MASTER_KEY, ...Object.values(OPENAPI_ENV)]) {
      if (value !== undefined && value.length > 4) expect(text).not.toContain(value);
    }
    expect(text).not.toMatch(/localhost|127\.0\.0\.1|\.invalid|swagger-ui/);
  });
});

describe('documented operations', () => {
  it('describes the public probes with stable operationIds and their real responses', async () => {
    const doc = await createOpenApiDocument();
    const healthz = doc.paths['/healthz'];
    const readyz = doc.paths['/readyz'];
    expect(Object.keys(healthz ?? {})).toEqual(['get']);
    expect(Object.keys(readyz ?? {})).toEqual(['get']);
    expect(healthz?.get?.operationId).toBe('getHealthz');
    expect(readyz?.get?.operationId).toBe('getReadyz');
    // Public and tenant-free: no security requirement, no parameter.
    expect(healthz?.get?.security).toBeUndefined();
    expect(readyz?.get?.parameters).toEqual([]);

    const ok = { 'application/json': { schema: { $ref: '#/components/schemas/ProbeStatusDto' } } };
    expect(healthz?.get?.responses).toEqual({ 200: expect.objectContaining({ content: ok }) });
    expect(readyz?.get?.responses).toEqual({
      200: expect.objectContaining({ content: ok }),
      503: expect.objectContaining({
        content: {
          'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDto' } },
        },
      }),
    });
    expect(schemaOf(doc, 'ProbeStatusDto')).toEqual({
      type: 'object',
      properties: { status: { type: 'string', enum: ['ok'] } },
      required: ['status'],
    });
  });
});

describe('development push check (S0-11c)', () => {
  it('documents both operations with their bodies and problem answers', async () => {
    const doc = await createOpenApiDocument();
    for (const [path, operationId, request, response] of [
      [
        '/dev/push/subscribe',
        'devPushSubscribe',
        'DevPushSubscribeRequestDto',
        'DevPushSubscribeResponseDto',
      ],
      ['/dev/push/test', 'devPushTest', 'DevPushTestRequestDto', 'DevPushTestResponseDto'],
    ] as const) {
      const operation = doc.paths[path]?.post;
      expect(Object.keys(doc.paths[path] ?? {})).toEqual(['post']);
      expect(operation?.operationId).toBe(operationId);
      expect(operation?.summary).toMatch(/^Development only \(absent in production\)/);
      expect(operation?.requestBody).toMatchObject({
        required: true,
        content: { 'application/json': { schema: { $ref: `#/components/schemas/${request}` } } },
      });
      const responses = operation?.responses ?? {};
      expect(responses[200]).toMatchObject({
        content: { 'application/json': { schema: { $ref: `#/components/schemas/${response}` } } },
      });
      for (const status of [400, 403, 415, 503]) {
        expect(Object.keys((responses[status] as { content?: object }).content ?? {})).toEqual([
          PROBLEM_CONTENT_TYPE,
        ]);
      }
    }
  });

  it('declares the Retry-After header of the 429 cooldown', async () => {
    const doc = await createOpenApiDocument();
    const cooldown = doc.paths['/dev/push/test']?.post?.responses[429] as
      { headers?: Record<string, { schema?: object }> } | undefined;
    expect(cooldown?.headers?.['Retry-After']?.schema).toEqual({ type: 'integer', minimum: 1 });
  });

  it('documents exactly the fields of the shared zod contracts, with the same required ones', async () => {
    const doc = await createOpenApiDocument();
    const pairs: [string, z.ZodObject][] = [
      ['PushSubscribeRequestDto', pushSubscribeRequestSchema],
      ['PushSubscriptionDto', pushSubscribeRequestSchema.shape.subscription],
      ['PushSubscriptionKeysDto', pushSubscribeRequestSchema.shape.subscription.shape.keys],
      ['PushDeviceDto', pushDeviceSchema],
      ['PushDeviceListDto', pushDeviceListSchema],
      ['PushTestRequestDto', pushTestRequestSchema],
      ['PushOpenedRequestDto', pushOpenedRequestSchema],
      ['PushTestResponseDto', pushTestResponseSchema],
      ['NotificationSettingsDto', notificationSettingsSchema],
      ['DevPushSubscribeRequestDto', devPushSubscribeRequestSchema],
      ['DevPushSubscriptionDto', devPushSubscribeRequestSchema.shape.subscription],
      ['DevPushSubscriptionKeysDto', devPushSubscribeRequestSchema.shape.subscription.shape.keys],
      ['DevPushSubscribeResponseDto', devPushSubscribeResponseSchema],
      ['DevPushTestRequestDto', devPushTestRequestSchema],
      ['DevPushTestResponseDto', devPushTestResponseSchema],
      // S1-07i: the auth bodies follow the same rule.
      ['LoginRequestDto', loginRequestSchema],
      ['PasswordChangeRequestDto', passwordChangeRequestSchema],
      ['CredentialConsumeRequestDto', credentialTokenConsumeRequestSchema], // S1-10e
      ['CredentialLinkResponseDto', credentialLinkResponseSchema],
      ['AccessTokenResponseDto', accessTokenResponseSchema],
      ['OtpVerifyRequestDto', otpVerifyRequestSchema], // S1-11e
      ['OtpResendRequestDto', otpResendRequestSchema],
      // S1-15m: the Super Admin auth bodies too.
      ['PlatformLoginRequestDto', platformLoginRequestSchema],
      ['PlatformAccessTokenResponseDto', platformAccessTokenResponseSchema],
      // S1-16l: Super Admin tenant management.
      ['PlatformTenantCreateRequestDto', platformTenantCreateRequestSchema],
      ['PlatformTenantOwnerDto', platformTenantCreateRequestSchema.shape.owner],
      ['PlatformTenantCreateResponseDto', platformTenantCreateResponseSchema],
      ['PlatformTenantListDto', platformTenantListResponseSchema],
      ['PlatformPlanDto', platformPlanSchema],
      ['PlatformPlanListDto', platformPlanListResponseSchema],
      ['PlatformTenantSummaryDto', platformTenantSummarySchema],
      ['PlatformTenantDetailDto', platformTenantDetailSchema],
      ['PlatformSubscriptionDto', tenantSubscriptionSchema],
      ['PlatformDomainDto', tenantDomainSchema],
      ['PlatformDomainRequestDto', tenantDomainRequestSchema],
      ['PlatformTenantSuspendRequestDto', tenantSuspendRequestSchema],
      ['PlatformSubscriptionChangeRequestDto', subscriptionChangeRequestSchema],
      ['PlatformSubscriptionChangeResponseDto', subscriptionChangeResponseSchema],
      // S2-18c: Super Admin channel health.
      ['PlatformChannelHealthListDto', platformChannelHealthListSchema],
      ['PlatformChannelHealthOverviewDto', platformChannelHealthOverviewSchema],
      ['PlatformChannelStateCountsDto', channelStateCountsSchema],
      ['PlatformChannelHealthTenantDto', platformChannelHealthTenantSchema],
      ['PlatformChannelHealthTenantDetailDto', platformChannelHealthTenantDetailSchema],
      ['PlatformChannelHealthTenantRefDto', platformChannelHealthTenantDetailSchema.shape.tenant],
      ['PlatformChannelHealthAccountDto', platformChannelHealthAccountSchema],
      // S2-11c: owner-only channel accounts.
      ['ChannelAccountDto', channelAccountSchema],
      ['ChannelAccountListDto', channelAccountListSchema],
      ['ChannelAccountCreateDto', channelAccountCreateRequestSchema],
      ['ChannelAccountRescanDto', channelAccountRescanRequestSchema],
      ['ChannelAccountQrImageDto', channelAccountQrImageSchema],
      ['ChannelAccountQrDto', channelAccountQrSchema],
      // S1-08i: GET /api/me and its nested parts.
      ['MeResponseDto', meResponseSchema],
      ['MeUserDto', meResponseSchema.shape.user],
      ['MeMembershipDto', meResponseSchema.shape.memberships.element],
      ['MeRoleDto', meResponseSchema.shape.memberships.element.shape.role],
      ['MeBranchDto', meResponseSchema.shape.branches.element],
      ['ScopeDto', scopeSchema],
      // S1-12a: tenant profile and subscription.
      ['TenantProfileDto', tenantProfileResponseSchema],
      ['TenantSettingsDto', tenantProfileResponseSchema.shape.settings],
      ['TenantSubscriptionDto', tenantSubscriptionResponseSchema],
      ['SubscriptionPlanDto', tenantSubscriptionResponseSchema.shape.plan],
      // S1-13c: staff list and detail.
      ['StaffDto', staffSchema],
      ['StaffMembershipDto', staffMembershipSchema],
      ['StaffRoleDto', staffMembershipSchema.shape.role],
      ['StaffBranchDto', staffMembershipSchema.shape.branch.unwrap()],
      ['StaffListDto', staffListResponseSchema],
      // S1-13f: staff creation.
      ['StaffCreateRequestDto', staffCreateRequestSchema],
      ['StaffAssignmentDto', staffAssignmentSchema],
      ['StaffCreateResponseDto', staffCreateResponseSchema],
      // S1-13g: profile update.
      ['StaffUpdateRequestDto', staffUpdateRequestSchema],
      // S1-13h: role replacement.
      ['StaffAssignmentsReplaceRequestDto', staffAssignmentsReplaceRequestSchema],
      // S1-14b: role reads.
      ['PermissionCatalogueDto', permissionCatalogueResponseSchema],
      ['PermissionCatalogueEntryDto', permissionCatalogueEntrySchema],
      ['RoleSummaryDto', roleSummarySchema],
      ['RoleDto', roleSchema],
      ['RoleGrantDto', auditPermissionGrantSchema],
      ['RoleListDto', roleListResponseSchema],
      // S1-14e: role creation.
      ['RoleCreateRequestDto', roleCreateRequestSchema],
      ['RoleUpdateRequestDto', roleUpdateRequestSchema],
      // S1-23a: audit trail read.
      ['AuditLogListDto', auditLogListResponseSchema],
      ['AuditLogEntryDto', auditLogEntrySchema],
      ['AuditLogActorDto', auditLogEntrySchema.shape.actor],
    ];
    for (const [name, schema] of pairs) {
      const dto = schemaOf(doc, name);
      const keys = Object.keys(schema.shape);
      const required = keys.filter((key) => !schema.shape[key]!.safeParse(undefined).success);
      expect(Object.keys(dto?.properties ?? {}).sort(), name).toEqual([...keys].sort());
      expect([...(dto?.required ?? [])].sort(), name).toEqual([...required].sort());
    }
  });
});

describe('Staff DTOs carry the constraints of the shared contract (S1-13c)', () => {
  it('documents the update body rules: at least one field, fullName not blank (S1-13g)', async () => {
    const doc = await createOpenApiDocument();
    const dto = schemaOf(doc, 'StaffUpdateRequestDto');
    expect((dto as { description?: string } | undefined)?.description).toMatch(/at least one/i);
    expect(dto?.required ?? []).toEqual([]);
    expect(dto?.properties?.fullName).toMatchObject({
      minLength: 1,
      maxLength: STAFF_NAME_MAX_LENGTH,
    });
    expect(staffUpdateRequestSchema.safeParse({}).success).toBe(false);
    expect(staffUpdateRequestSchema.safeParse({ fullName: '   ' }).success).toBe(false);
  });

  it('agree on enums, bounds and nullability, and the zod schema accepts what the DTO describes', async () => {
    const doc = await createOpenApiDocument();
    const staff = schemaOf(doc, 'StaffDto')?.properties ?? {};
    expect(staff.status).toMatchObject({ enum: [...STAFF_STATUSES] });
    expect(staff.phone).toMatchObject({ nullable: true });
    expect(staff.phone).not.toHaveProperty('pattern');
    expect(staff.memberships).not.toHaveProperty('maxItems');
    const list = schemaOf(doc, 'StaffListDto')?.properties ?? {};
    expect(list.items).toMatchObject({ maxItems: STAFF_PAGE_LIMIT_MAX });
    expect(list.total).toMatchObject({ type: 'integer', minimum: 0 });
    const sample = {
      id: '0190a1b2-0000-7000-8000-000000000001',
      fullName: 'A',
      phone: '+84900000001',
      email: null,
      status: 'invited',
      lastLoginAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      memberships: [],
      hasHiddenMemberships: true,
    };
    expect(staffSchema.safeParse(sample).success).toBe(true);
    expect(staffSchema.safeParse({ ...sample, passwordHash: 'x' }).success).toBe(false);
    expect(
      staffListResponseSchema.safeParse({ items: [sample], nextCursor: null, total: 1 }).success,
    ).toBe(true);
  });
});

describe('Problem: Swagger DTO, shared zod schema and toProblem agree', () => {
  const req = (route?: string) =>
    ({ originalUrl: '/x/123', id: 'req-1', route: route && { path: route } }) as unknown as Request;
  const samples = [
    toProblem(new AppException(409, 'SLOT_TAKEN', 'Giờ này đã có người đặt'), req('/slots/:id')),
    toProblem(new AppException(503, 'NOT_READY'), req('/readyz')),
    toProblem(new HttpException('internal text', 404), req()),
    toProblem(new HttpException('teapot', 418), req()),
    toProblem(new HttpException('odd', 499), req()),
    toProblem(new DbAccessError('DB_CLOSED'), req('/x')),
    toProblem(new Error('boom'), req('/x')),
    // requestIdOf's fallback: the request-id middleware did not run.
    toProblem(new HttpException('early', 400), {
      originalUrl: '/x',
      route: { path: '/x' },
    } as unknown as Request),
  ];

  it('derives every status code with the shared errorCodeForStatus', () => {
    for (let status = 400; status <= 599; status++) {
      expect(toProblem(new HttpException('x', status), req()).code, String(status)).toBe(
        errorCodeForStatus(status),
      );
    }
    expect(samples.at(-1)?.requestId).toBe('');
  });

  /** The constraints this repository's DTOs use, checked against a runtime value. */
  function conforms(value: unknown, schema: Schema): boolean {
    if (schema.enum && !schema.enum.includes(value)) return false;
    if (schema.type === 'integer') {
      return (
        Number.isInteger(value) &&
        (schema.minimum === undefined || (value as number) >= schema.minimum) &&
        (schema.maximum === undefined || (value as number) <= schema.maximum)
      );
    }
    if (typeof value !== 'string' || schema.type !== 'string') return false;
    return (
      (schema.pattern === undefined || new RegExp(schema.pattern).test(value)) &&
      (schema.minLength === undefined || value.length >= schema.minLength) &&
      (schema.maxLength === undefined || value.length <= schema.maxLength)
    );
  }

  it('documents exactly the zod fields, with the same required ones', async () => {
    const dto = schemaOf(await createOpenApiDocument(), 'ProblemDto');
    const shape = problemSchema.shape;
    const keys = Object.keys(shape) as (keyof typeof shape)[];
    const required = keys.filter((key) => !shape[key].safeParse(undefined).success);
    expect(Object.keys(dto?.properties ?? {}).sort()).toEqual([...keys].sort());
    expect([...(dto?.required ?? [])].sort()).toEqual([...required].sort());
  });

  it.each(samples.map((problem, index) => [`${index}:${problem.code}`, problem] as const))(
    '%s: valid for problemSchema and for the documented schema',
    async (_code, problem) => {
      expect(problemSchema.parse(problem)).toEqual(problem);
      const dto = schemaOf(await createOpenApiDocument(), 'ProblemDto');
      for (const key of dto?.required ?? []) expect(problem).toHaveProperty(key);
      for (const [key, value] of Object.entries(problem)) {
        const property = dto?.properties?.[key];
        expect(property, key).toBeDefined();
        expect(conforms(value, property ?? {}), `${key}=${String(value)}`).toBe(true);
      }
    },
  );

  it('is sent by the filter with the content type the 503 response documents', async () => {
    const doc = await createOpenApiDocument();
    const notReady = doc.paths['/readyz']?.get?.responses[503] as { content?: object } | undefined;
    const documented = Object.keys(notReady?.content ?? {});
    expect(documented).toEqual([PROBLEM_CONTENT_TYPE]);
    // The header ProblemFilter really sends, over HTTP on an ephemeral loopback port.
    @Controller('fails')
    class FailingController {
      @Get()
      fail(): never {
        throw new AppException(503, 'NOT_READY');
      }
    }
    @Module({ controllers: [FailingController] })
    class FailingModule {}
    const logger = createLogger('silent');
    const app = await NestFactory.create(FailingModule, { logger: false });
    app.useGlobalFilters(new ProblemFilter(logger));
    try {
      await app.listen(0, '127.0.0.1');
      const res = await fetch(`${await app.getUrl()}/fails`);
      expect(res.status).toBe(503);
      expect(res.headers.get('content-type')?.split(';')[0]).toBe(documented[0]);
      expect(problemSchema.parse(await res.json())).toMatchObject({ code: 'NOT_READY' });
    } finally {
      await app.close();
    }
  });

  it('rejects what the documented schema rejects', async () => {
    const dto = schemaOf(await createOpenApiDocument(), 'ProblemDto');
    const valid = samples[0];
    for (const [key, value] of [
      ['status', 302],
      ['code', 'x-code'],
      ['instance', 'x'],
      ['detail', 'x'.repeat(501)],
    ] as const) {
      expect(conforms(value, dto?.properties?.[key] ?? {})).toBe(false);
      expect(problemSchema.safeParse({ ...valid, [key]: value }).success).toBe(false);
    }
  });
});

describe('pagination schemas', () => {
  it('match the shared cursor contract, with no query DTO registered as a component', async () => {
    const doc = await createOpenApiDocument();
    expect(Object.keys(doc.components?.schemas ?? {}).sort()).toEqual(
      [
        ...Object.keys(AUTH_MODELS),
        // US-CMP-26: the one image of a broadcast campaign.
        'CampaignImageMetaDto',
        'CampaignImageUploadDto',
        'CampaignImageUrlDto',
        ...Object.keys(OTP_MODELS),
        ...Object.keys(PLATFORM_AUTH_MODELS),
        ...Object.keys(PLATFORM_TENANT_MODELS),
        ...Object.keys(PLATFORM_CHANNEL_HEALTH_MODELS),
        ...Object.keys(ME_MODELS),
        ...Object.keys(TENANT_MODELS),
        ...Object.keys(BRANCH_MODELS),
        ...Object.keys(CHANNEL_ACCOUNT_MODELS),
        ...Object.keys(CHANNEL_HEALTH_MODELS),
        ...Object.keys(INBOX_MODELS),
        ...Object.keys(OUTBOUND_MODELS),
        ...Object.keys(ASSIGNEE_MODELS),
        ...Object.keys(OUTREACH_MODELS), // S34-01b
        ...Object.keys(PHONE_LOOKUP_MODELS), // S34-02b
        ...Object.keys(NOTE_MODELS),
        ...Object.keys(RECALLED_MODELS),
        ...Object.keys(CUSTOMER_MODELS),
        ...Object.keys(CUSTOMER_BILLING_MODELS), // S19-03b
        ...Object.keys(CUSTOMER_BALANCE_ADJUSTMENT_MODELS), // S33-04a
        ...Object.keys(BRANCH_ORDER_MODELS), // S25-05a
        ...Object.keys(CUSTOMER_PACKAGE_MODELS), // S13-01b
        'CustomerImportPreviewDto',
        'CustomerImportRowErrorDto',
        'CustomerImportStatusDto',
        'CustomerImportStatusErrorDto',
        'CustomerMatchCandidateDto',
        'CustomerMatchCustomerDto',
        'MatchImportSegmentDto',
        'MatchRowDecisionDto',
        'UploadSegmentBodyDto',
        'CustomerMatchImportDto',
        'CustomerMatchRowDto',
        'CustomerMatchRowsDto',
        ...Object.keys(CLINICAL_MODELS), // S3-12d
        ...Object.keys(CUSTOMER_DEFINITION_MODELS),
        ...Object.keys(BOOKING_SERVICE_MODELS), // S4-05c
        ...Object.keys(APPOINTMENT_MODELS), // S4-07a
        'CustomerAppointmentsPageDto',
        // S4 appointment actions, booking link, session note, SPA version
        'BookingLinkBranchDto',
        'BookingLinkBranchesDto',
        'BookingLinkDto',
        'BookingLinkResponseDto',
        'CancelAppointmentDto',
        'CompleteAppointmentDto',
        'CompleteAppointmentResultDto',
        'ConfirmAppointmentDto',
        'CreateWalkInDto', // S30-02a
        'CreateBookingLinkDto',
        'ProposeAppointmentDto',
        'ProposeAppointmentResultDto',
        'RejectAppointmentDto',
        'SessionNoteDto',
        'SessionNoteResultDto',
        'SpaVersionDto',
        // S4-05d..f: booking resources, branch settings, staff skills, tenant flag (DTOs registered by their controllers)
        'BookingPatchDto',
        'BookingResourceDto',
        'BookingResourceListDto',
        'BookingSettingsDto',
        'BookingTemplateDto',
        'BookingTemplatesDto',
        'BranchBookingSettingsDto',
        'BranchSetupChecklistDto',
        'BranchSetupItemDto',
        'BranchSetupServiceDto',
        'ClosureDto',
        'CreateBookingResourceBodyDto',
        'OpeningIntervalDto',
        'PutBranchBookingSettingsBodyDto',
        'PutStaffSkillsBodyDto',
        'SetBookingResourceCountsBodyDto',
        'StaffSkillsEntryDto',
        'StaffSkillsListDto',
        'StaffSkillsResultDto',
        'TemplatePatchDto',
        'UpdateBookingResourceBodyDto',
        // S5-05a..c: shift templates, roster and coverage.
        'BulkPutShiftsBodyDto',
        'CopyShiftWeekBodyDto',
        'CreateShiftTemplateBodyDto',
        'PutShiftDayBodyDto',
        'PutShiftTemplateBodyDto',
        'ShiftBulkResultDto',
        'ShiftCopyResultDto',
        'ShiftCoverageDto',
        'ShiftDayResultDto',
        'ShiftDto',
        'ShiftListDto',
        'ShiftPerformerDto',
        'ShiftTemplateDto',
        'ShiftTemplateListDto',
        'ShiftTemplateResultDto',
        'ShiftTemplateSegmentDto',
        'ShiftTemplateWarningDto',
        'SkippedShiftDayDto',
        'SuggestedShiftTemplatesDto',
        'UncoveredDayDto',
        // S5-06a..c: time-off requests and shift swaps.
        'CancelTimeOffDto',
        'CreateShiftSwapDto',
        'CreateTimeOffDto',
        'DecisionDto',
        'RejectDto',
        'RejectTimeOffDto',
        'SwapItemDto',
        'SwapResultDto',
        'TimeOffDecisionDto',
        'TimeOffItemDto',
        'TimeOffListDto',
        // S5-08a/c, S5-09a/b: reminder settings and results, acknowledge, my day.
        'AppointmentAckDto',
        'AppointmentReminderDto',
        'BookingReminderSettingsDto',
        'MeTodayAppointmentDto',
        'MeTodayCustomerDto',
        'MeTodayDto',
        'MeTodayShiftDto',
        'MeTodayTimeOffDto',
        // S16-08a: own schedule.
        'MyScheduleDayDto',
        'MyScheduleDto',
        'MyScheduleSegmentDto',
        'MyScheduleTimeOffDto',
        'ReminderTogglesDto',
        'DashboardCardsDto', // S5-11b
        'DashboardDto',
        'AffectedCardDto',
        'UnansweredChatsCardDto',
        // S6 campaign, segment
        'CampaignActionBodyDto',
        'CampaignAudienceOptionsDto',
        'CampaignBookingsCardDto', // S7-11a/b
        'CampaignDto',
        'CampaignEligibilityExclusionDto',
        'CampaignEligibilityPreviewBodyDto',
        'CampaignEligibilityPreviewDto',
        'CampaignEligibilityTriggerDto',
        'CampaignEnrollmentListDto',
        'CampaignEnrollmentReadDto',
        'CampaignHistoryDto',
        'CampaignHistoryListDto',
        'CampaignListDto',
        'CampaignRecipientCountsDto',
        'CampaignRecipientDto',
        'CampaignRecipientListDto',
        'CampaignReplyDto',
        'CampaignReplyListDto',
        'CampaignReportCodeCountDto',
        'CampaignReportDto',
        'CampaignReportFailuresDto',
        'CampaignReportMetricsDto',
        'CampaignReportSkippedDto',
        'CampaignReportStepDto',
        'CampaignSettingsDto',
        'CampaignSettingsPatchDto',
        'CampaignStepInputDto',
        'CampaignTotalsReportDto',
        'CampaignTriggerInputDto',
        'CreateCampaignBodyDto',
        'CreateSegmentBodyDto',
        'PatchCampaignBodyDto',
        'PatchSegmentBodyDto',
        'RejectCampaignBodyDto',
        'SegmentDto',
        'SegmentListDto',
        'SegmentPreviewBodyDto',
        'SegmentPreviewExclusionDto',
        'SegmentPreviewResponseDto',
        'SegmentPreviewSampleDto',
        'UnfriendedLimitDto',
        ...Object.keys(NOTIFICATION_MODELS),
        ...Object.keys(REPORT_MODELS),
        ...Object.keys(BILLING_REPORT_MODELS),
        ...Object.keys(QUICK_REPLY_MODELS),
        ...Object.keys(ROLE_MODELS),
        ...Object.keys(STAFF_MODELS),
        ...Object.keys(AUDIT_LOG_MODELS),
        ...Object.keys(SESSION_MODELS),
        ...Object.keys(PASSWORD_CHANGE_MODELS),
        ...Object.keys(CREDENTIAL_TOKEN_MODELS),
        ...Object.keys(DEV_PUSH_MODELS),
        ...Object.keys(PUSH_MODELS),
        'LoginOtpSettingsRequestDto',
        'PageDto',
        'ProbeStatusDto',
        'ProblemDto',
        // S8 inventory: catalogue, warehouses, suppliers, norms, stock documents
        'CreateProductBodyDto',
        'CreateSupplierBodyDto',
        'CreateWarehouseBodyDto',
        'InventoryCardDto',
        'InventoryServiceDto',
        'InventoryServicesDto',
        'NormLineDto',
        'NormPutLineBodyDto',
        'NormSetDto',
        'ProductDto',
        'ProductPageDto',
        'ProductUnitBodyDto',
        'ProductUnitDto',
        'PurchaseOrderReceiptLotDto',
        'PutNormSetBodyDto',
        'StockDocumentBodyDto',
        'StockDocumentDto',
        'StockDocumentLineBodyDto',
        'StockMovementDto',
        'StockReversalBodyDto',
        'SupplierDto',
        'SupplierPageDto',
        'UpdateProductBodyDto',
        'UpdateSupplierBodyDto',
        'UpdateWarehouseBodyDto',
        'WarehouseDto',
        'WarehousePageDto',
      ].sort(),
    );
    const page = schemaOf(doc, 'PageDto');
    expect(page?.required).toEqual(['items', 'nextCursor']);
    expect(page?.properties?.nextCursor).toMatchObject({ type: 'string', nullable: true });
  });

  it('documents exact continuous read contracts and only the supported campaign input fields', async () => {
    const doc = await createOpenApiDocument();
    type Input = Schema & {
      format?: string;
      default?: unknown;
      properties?: Record<string, Input>;
      items?: Input;
      oneOf?: Input[];
      anyOf?: Input[];
      allOf?: Input[];
      additionalProperties?: boolean | Input;
    };
    const resolve = (node: Input): Input => {
      if (!node.$ref) return node;
      expect(node.$ref.startsWith('#/components/schemas/')).toBe(true);
      const target = doc.components?.schemas?.[node.$ref.split('/').pop()!] as Input | undefined;
      expect(target, node.$ref).toBeDefined();
      return target!;
    };
    const schema = (name: string) => {
      const node = doc.components?.schemas?.[name] as Input | undefined;
      expect(node, name).toBeDefined();
      return node!;
    };
    // Exact field sets, rather than a forbidden-name regex; follow every composition and item.
    const inspect = (root: Input, expected: Record<string, string[]>) => {
      const found = new Map<string, Set<string>>();
      const seen = new Set<string>();
      const ids = new Set([
        '$.branchId',
        '$.channelAccountId',
        '$.channelAccountIds[]',
        '$.segmentId',
        '$.imageId',
        '$.trigger.serviceIds[]',
      ]);
      const walk = (raw: Input, path: string) => {
        if (raw.$ref) {
          const key = `${path}:${raw.$ref}`;
          if (seen.has(key)) return;
          seen.add(key);
        }
        const node = resolve(raw);
        expect(node.additionalProperties, path).not.toBe(true);
        expect(typeof node.additionalProperties === 'object', path).toBe(false);
        const arms = [...(node.oneOf ?? []), ...(node.anyOf ?? []), ...(node.allOf ?? [])];
        if (node.type === 'object')
          expect(Boolean(node.properties) || arms.length > 0, path).toBe(true);
        if (node.properties) {
          const keys = found.get(path) ?? new Set<string>();
          for (const [key, child] of Object.entries(node.properties)) {
            keys.add(key);
            walk(child, `${path}.${key}`);
          }
          found.set(path, keys);
        }
        for (const arm of arms) walk(arm, path);
        if (node.items) walk(node.items, `${path}[]`);
        if (node.format === 'uuid') expect(ids.has(path), `documented identity ${path}`).toBe(true);
      };
      walk(root, '$');
      expect(
        Object.fromEntries([...found].map(([path, keys]) => [path, [...keys].sort()])),
      ).toEqual(
        Object.fromEntries(
          Object.entries(expected).map(([path, keys]) => [path, [...keys].sort()]),
        ),
      );
    };
    const trigger = ['type', 'serviceIds', 'delayMinutes', 'inactiveDays', 'daysBefore'];
    const steps = ['delayDays', 'template'];
    const audienceOptions = [
      'includeOpenConversations',
      'includeRecentContacts',
      'lookupUnknown',
      'messageFirst',
    ];
    inspect(schema('CreateCampaignBodyDto'), {
      $: [
        'name',
        'branchId',
        'channelAccountId',
        'channelAccountIds',
        'segmentId',
        'template',
        'startsAt',
        'kind',
        'trigger',
        'steps',
        'endsAt',
        'audienceOptions',
        'imageId',
      ],
      '$.audienceOptions': audienceOptions,
      '$.trigger': trigger,
      '$.steps[]': steps,
    });
    inspect(schema('PatchCampaignBodyDto'), {
      $: [
        'version',
        'name',
        'segmentId',
        'template',
        'startsAt',
        'trigger',
        'steps',
        'endsAt',
        'audienceOptions',
        'imageId',
      ],
      '$.audienceOptions': audienceOptions,
      '$.trigger': trigger,
      '$.steps[]': steps,
    });
    expect(schema('CampaignTriggerInputDto').properties?.daysBefore).toMatchObject({
      type: 'integer',
      enum: [7, 1],
    });
    inspect(schema('CampaignEligibilityPreviewBodyDto'), {
      $: ['branchId', 'channelAccountId', 'channelAccountIds', 'segmentId', 'kind', 'trigger'],
      '$.trigger': ['type', 'inactiveDays'],
    });
    const preview = doc.paths['/campaigns/eligibility-preview']?.post;
    const enrollments = doc.paths['/campaigns/{id}/enrollments']?.get;
    expect(preview?.operationId).toBe('previewCampaignEligibility');
    expect(enrollments?.operationId).toBe('listCampaignEnrollments');
    for (const operation of [preview, enrollments]) {
      expect(operation).toBeDefined();
      expect(operation!.responses['200']).toBeDefined();
      expect(operation!.responses['201']).toBeUndefined();
      for (const status of ['400', '401', '403', '404']) {
        expect(operation!.responses[status]).toMatchObject({
          content: {
            [PROBLEM_CONTENT_TYPE]: { schema: { $ref: '#/components/schemas/ProblemDto' } },
          },
        });
      }
    }
    expect(preview!.responses['422']).toBeDefined();
    expect(JSON.stringify(preview!.responses['400'])).toContain('TRIGGER_INVALID');
    expect(JSON.stringify(preview!.responses['422'])).toContain('CAMPAIGN_SEGMENT_UNAVAILABLE');
    for (const operation of [preview!, enrollments!]) {
      expect(JSON.stringify(operation.responses['403'])).toContain('CAMPAIGN_DISABLED');
      expect(JSON.stringify(operation.responses['404'])).toContain('NOT_FOUND');
    }
    const previewInput = schema('CampaignEligibilityPreviewBodyDto');
    expect(previewInput.required?.slice().sort()).toEqual(['branchId', 'kind', 'trigger']);
    expect(previewInput.properties?.kind).toMatchObject({
      type: 'string',
      enum: ['reactivation', 'drip'],
    });
    expect(previewInput.properties?.segmentId).toMatchObject({
      type: 'string',
      format: 'uuid',
      nullable: true,
    });
    const previewTrigger = resolve(previewInput.properties!.trigger!);
    expect(previewTrigger.properties?.type).toMatchObject({
      enum: ['reactivation', 'segment_entry'],
    });
    expect(previewTrigger.properties?.inactiveDays).toMatchObject({
      type: 'integer',
      minimum: 30,
      maximum: 365,
      default: 60,
    });
    const previewResult = schema('CampaignEligibilityPreviewDto');
    expect(Object.keys(previewResult.properties ?? {}).sort()).toEqual([
      'afterExclusions',
      'exclusions',
      'sample',
      'total',
    ]);
    for (const key of ['total', 'afterExclusions'])
      expect(previewResult.properties?.[key]).toMatchObject({ type: 'integer', minimum: 0 });
    expect(previewResult.properties?.sample).toMatchObject({
      type: 'array',
      nullable: true,
      maxItems: 20,
    });
    expect(schema('CampaignEligibilityExclusionDto').properties?.reason).toMatchObject({
      enum: ['no_thread', 'opted_out', 'open_conversation', 'recent_contact', 'frequency_cap'],
    });
    const parameters = (enrollments!.parameters ?? []).map((p) => {
      expect('$ref' in p).toBe(false);
      return p as { name: string; in: string; required?: boolean; schema?: Input };
    });
    expect(
      parameters
        .filter((p) => p.in === 'query')
        .map((p) => p.name)
        .sort(),
    ).toEqual(['currentStep', 'cursor', 'limit', 'reason', 'status']);
    const query = (name: string) => parameters.find((p) => p.in === 'query' && p.name === name);
    expect(query('currentStep')).toMatchObject({
      required: false,
      schema: { type: 'integer', minimum: 1, maximum: 5 },
    });
    expect(query('limit')).toMatchObject({
      required: false,
      schema: { type: 'integer', minimum: 1, maximum: 50, default: 30 },
    });
    expect(query('cursor')).toMatchObject({
      required: false,
      schema: { type: 'string', maxLength: 200 },
    });
    expect(query('status')?.schema?.enum).toEqual(['active', 'completed', 'stopped']);
    const stopReasons = [
      'opted_out',
      'replied',
      'booked',
      'left_segment',
      'merged',
      'appointment_reverted',
      'rebooked',
      'campaign_ended',
      'campaign_cancelled',
      'steps_changed',
      'package_changed',
    ];
    expect(query('reason')?.schema?.enum).toEqual(stopReasons);
    const enrollment = schema('CampaignEnrollmentReadDto');
    expect(Object.keys(enrollment.properties ?? {}).sort()).toEqual([
      'anchorAt',
      'createdAt',
      'currentStep',
      'customerId',
      'endedAt',
      'id',
      'name',
      'phone',
      'shortId',
      'status',
      'stopReason',
      'triggerType',
    ]);
    expect(enrollment.properties?.currentStep).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 5,
    });
    expect(enrollment.properties?.status?.enum).toEqual(['active', 'completed', 'stopped']);
    expect(enrollment.properties?.stopReason).toMatchObject({ enum: stopReasons, nullable: true });
    for (const key of ['name', 'phone', 'anchorAt', 'endedAt'])
      expect(enrollment.properties?.[key]?.nullable).toBe(true);
    expect(enrollments!.responses['200']).toMatchObject({
      content: {
        'application/json': { schema: { $ref: '#/components/schemas/CampaignEnrollmentListDto' } },
      },
    });
    expect(preview!.responses['200']).toMatchObject({
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/CampaignEligibilityPreviewDto' },
        },
      },
    });
    expect(
      Object.entries(doc.paths).flatMap(([path, item]) =>
        /\/campaigns\/\{id\}\/(recipients|enrollments)(\/|$)/.test(path)
          ? ['post', 'put', 'patch', 'delete'].filter((method) => method in item)
          : [],
      ),
    ).toEqual([]);
    expect(
      Object.keys(doc.paths).filter((path) => /^\/campaigns.*\/export(\/|$)/.test(path)),
    ).toEqual([]);
    // S7-06f's existing recipient metadata remains part of the mounted read contract.
    const recipient = schema('CampaignRecipientDto');
    expect(recipient.properties?.enrollmentId).toMatchObject({
      type: 'string',
      format: 'uuid',
      nullable: true,
    });
    expect(recipient.properties?.stepNo).toMatchObject({ type: 'integer', minimum: 1, maximum: 5 });
    for (const key of ['dueAt', 'repliedAt'])
      expect(recipient.properties?.[key]).toMatchObject({
        type: 'string',
        format: 'date-time',
        nullable: true,
      });
  });
});

/** Test-only operations: a tenant-bound GET, POST (with its own 404/503) and DELETE, an exempt POST. */
function pipelineModule() {
  @Controller('test-pipeline')
  class TestPipelineController {
    @Get()
    @ApiOperation({ operationId: 'getTestPipeline' })
    @ApiOkResponse({ description: 'Ok.' })
    get(): void {}

    @Post()
    @ApiOperation({ operationId: 'postTestPipeline' })
    @ApiOkResponse({ description: 'Ok.' })
    @ApiProblemResponse(404, 'No such thing (THING_NOT_FOUND).')
    @ApiProblemResponse(503, 'Busy (THING_BUSY).', { headers: RETRY_AFTER_HEADER('Own wait.') })
    post(): void {}

    @Delete()
    @ApiOperation({ operationId: 'deleteTestPipeline' })
    @ApiOkResponse({ description: 'Ok.' })
    remove(): void {}

    @Post('exempt')
    @SameOriginExempt()
    @ApiOperation({ operationId: 'postTestPipelineExempt' })
    @ApiOkResponse({ description: 'Ok.' })
    exempt(): void {}
  }
  @Module({ controllers: [TestPipelineController] })
  class TestPipelineModule {}
  return TestPipelineModule;
}

type DocumentedResponse = {
  description: string;
  headers?: Record<string, { description?: string; schema?: object }>;
  content?: Record<string, { schema?: object }>;
};
const PROBLEM = { [PROBLEM_CONTENT_TYPE]: { schema: { $ref: '#/components/schemas/ProblemDto' } } };

describe('pipeline responses, declared once (S1-02b)', () => {
  const responses = (doc: OpenAPIObject, path: string, method: 'get' | 'post' | 'delete') =>
    (doc.paths[path]?.[method]?.responses ?? {}) as Record<string, DocumentedResponse>;

  it('ApiProblemResponse documents application/problem+json with the shared ProblemDto', async () => {
    const doc = await createOpenApiDocument([pipelineModule()]);
    const own = responses(doc, '/test-pipeline', 'post');
    expect(own[404]?.content).toEqual(PROBLEM);
    expect(own[503]?.content).toEqual(PROBLEM);
    expect(responses(doc, '/readyz', 'get')[503]).toEqual({
      description: 'Not ready (code NOT_READY); names no dependency.',
      content: PROBLEM,
    });
  });

  it('adds the tenant 404/503 (with Retry-After) to any tenant-bound operation automatically', async () => {
    const doc = await createOpenApiDocument([pipelineModule()]);
    const get = responses(doc, '/test-pipeline', 'get');
    expect(Object.keys(get).sort()).toEqual(['200', '401', '404', '503']); // 401: AuthGuard
    expect(get[404]).toEqual({ description: TENANT_RESPONSES[404]!.description, content: PROBLEM });
    expect(get[404]?.description).toContain('TENANT_NOT_FOUND');
    expect(get[503]?.headers?.['Retry-After']?.schema).toEqual({ type: 'integer', minimum: 1 });
    expect(get[503]?.content).toEqual(PROBLEM);
  });

  it('keeps HOST_LOOKUP_* internal: the documented wire code is SERVICE_UNAVAILABLE', () => {
    const text = TENANT_RESPONSES[503]!.description;
    expect(text).toMatch(/^Tenant resolution unavailable: SERVICE_UNAVAILABLE \(/);
    expect(text).toMatch(/internal causes HOST_LOOKUP_FAILED, HOST_LOOKUP_BUSY, never sent/);
    const req = { originalUrl: '/x' } as Request;
    expect(toProblem(new DbAccessError('HOST_LOOKUP_FAILED'), req)).toMatchObject({
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  it('adds the same-origin 403/415 to unsafe methods only, never to exempt operations', async () => {
    const doc = await createOpenApiDocument([pipelineModule()]);
    for (const method of ['post', 'delete'] as const) {
      const ops = responses(doc, '/test-pipeline', method);
      expect(ops[403]?.description).toBe(SAME_ORIGIN_RESPONSES[403]!.description);
      expect(ops[415]?.description).toBe(SAME_ORIGIN_RESPONSES[415]!.description);
      expect(ops[403]?.content).toEqual(PROBLEM);
    }
    expect(responses(doc, '/test-pipeline', 'get')[403]).toBeUndefined();
    const exempt = responses(doc, '/test-pipeline/exempt', 'post');
    expect(Object.keys(exempt).sort()).toEqual(['200', '401', '404', '503']);
  });

  it("merges into an endpoint's own 404/503: its description first, its headers kept", async () => {
    const doc = await createOpenApiDocument([pipelineModule()]);
    const own = responses(doc, '/test-pipeline', 'post');
    expect(own[404]?.description).toBe(
      `No such thing (THING_NOT_FOUND). ${TENANT_RESPONSES[404]!.description}`,
    );
    expect(own[503]?.description).toBe(`Busy (THING_BUSY). ${TENANT_RESPONSES[503]!.description}`);
    expect(own[503]?.headers?.['Retry-After']?.description).toBe('Own wait.');
    expect(own[404]?.headers).toBeUndefined();
  });

  it('dev-push keeps its own errors, now merged with the pipeline ones', async () => {
    const doc = await createOpenApiDocument();
    const test = responses(doc, '/dev/push/test', 'post');
    expect(test[404]?.description).toMatch(
      /^Unknown or expired handle \(PUSH_REGISTRATION_NOT_FOUND\)\. Tenant resolution/,
    );
    expect(test[503]?.description).toMatch(/^Push not configured \(PUSH_NOT_CONFIGURED\)\. Tenant/);
    expect(test[503]?.headers?.['Retry-After']).toBeDefined();
    expect(test[429]?.headers?.['Retry-After']?.description).toBe(
      'Seconds to wait before testing this endpoint again.',
    );
    expect(test[403]?.description).toBe(SAME_ORIGIN_RESPONSES[403]!.description);
    expect(test[415]?.description).toBe(SAME_ORIGIN_RESPONSES[415]!.description);
  });

  it('adds the bearer requirement and the 401 to authenticated operations only (S1-07i)', async () => {
    const doc = await createOpenApiDocument([pipelineModule()]);
    expect(doc.components?.securitySchemes?.[BEARER_SCHEME]).toEqual({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });
    const op = (path: string, method: 'get' | 'post') => doc.paths[path]?.[method];
    for (const [path, method] of [
      ['/test-pipeline', 'get'],
      ['/auth/logout', 'post'],
      ['/me', 'get'],
    ] as const) {
      expect(op(path, method)?.security).toEqual([{ [BEARER_SCHEME]: [] }]);
      const unauthorized = responses(doc, path, method)[401];
      expect(unauthorized?.description).toContain(AUTH_RESPONSES[401]!.description);
      expect(unauthorized?.content).toEqual(PROBLEM);
    }
    for (const [path, method] of [
      ['/healthz', 'get'],
      ['/brand/info', 'get'],
      ['/brand/icon/{name}', 'get'],
      ['/auth/login', 'post'],
      ['/auth/refresh', 'post'],
      ['/auth/otp/verify', 'post'],
      ['/auth/otp/resend', 'post'],
      ['/auth/credential-token/consume', 'post'],
      ['/dev/push/test', 'post'],
      ['/portal/auth/change-password', 'post'],
      ['/portal/auth/login', 'post'],
      ['/portal/auth/logout', 'post'],
      ['/portal/auth/register', 'post'],
      ['/portal/auth/reset', 'post'],
      ['/portal/auth/start', 'post'],
      ['/portal/auth/verify', 'post'],
      ['/portal/me', 'get'],
      ['/portal/me/appointments', 'get'],
      ['/portal/me/appointments', 'post'],
      ['/portal/me/appointments/{id}', 'get'],
      ['/portal/me/appointments/{id}/accept-proposal', 'post'],
      ['/portal/me/balance-history', 'get'],
      ['/portal/me/calls', 'post'],
      ['/portal/me/calls/current', 'get'],
      ['/portal/me/calls/{id}', 'get'],
      ['/portal/me/calls/{id}/accept', 'post'],
      ['/portal/me/calls/{id}/end', 'post'],
      ['/portal/me/consents', 'get'],
      ['/portal/me/consents', 'post'],
      ['/portal/me/holds', 'post'],
      ['/portal/me/orders', 'get'],
      ['/portal/me/packages', 'get'],
      ['/portal/me/packages/{id}', 'get'],
      ['/portal/me/packages/{id}/clinical', 'get'],
      ['/portal/me/packages/{id}/sessions', 'get'],
      ['/portal/me/payments', 'get'],
      ['/portal/me/treatment-history', 'get'],
    ] as const) {
      expect(op(path, method)?.security).toBeUndefined();
      expect(op(path, method)).toHaveProperty(['x-route-access'], 'public');
    }
    // login's own 401 is the credentials one, not AuthGuard's.
    expect(responses(doc, '/auth/login', 'post')[401]?.description).toMatch(
      /^Wrong credentials, whatever the reason \(AUTH_INVALID_CREDENTIALS\)\.$/,
    );
  });

  it('documents @RequirePermission() operations: tenant bearer, 401 and a 403 naming the permission (S1-08h)', async () => {
    @Controller('test-perm')
    @RequirePermission('customer.view')
    class TestPermissionController {
      @Get()
      @ApiOkResponse({ description: 'Ok.' })
      list(): void {}

      @Post('export')
      @RequirePermission('customer.export')
      @ApiOkResponse({ description: 'Ok.' })
      exportAll(): void {}

      @Get('mine')
      @Authenticated()
      @ApiOkResponse({ description: 'Ok.' })
      mine(): void {}

      @Get('open')
      @Public()
      @ApiOkResponse({ description: 'Ok.' })
      open(): void {}
    }
    @Module({ controllers: [TestPermissionController] })
    class TestPermissionModule {}
    const doc = await createOpenApiDocument([TestPermissionModule]);
    const op = (path: string, method: 'get' | 'post') => doc.paths[path]?.[method];
    expect(op('/test-perm', 'get')?.security).toEqual([{ [BEARER_SCHEME]: [] }]);
    expect(op('/test-perm', 'get')).toMatchObject({
      'x-route-access': 'permission',
      'x-permission': 'customer.view',
    });
    expect(responses(doc, '/test-perm', 'get')[401]?.description).toBe(
      AUTH_RESPONSES[401]!.description,
    );
    const denied = responses(doc, '/test-perm', 'get')[403];
    expect(denied?.description).toBe(permissionResponses('customer.view')[403]!.description);
    expect(denied?.content).toEqual(PROBLEM);
    // The method's own declaration wins; an unsafe method also carries the same-origin 403.
    const onExport = responses(doc, '/test-perm/export', 'post')[403]?.description;
    expect(onExport).toContain('customer.export at every scope (PERMISSION_DENIED)');
    expect(onExport).toContain(SAME_ORIGIN_RESPONSES[403]!.description);
    expect(onExport).not.toContain('customer.view');
    // Overrides keep their own semantics: no PermissionGuard 403.
    expect(op('/test-perm/mine', 'get')?.security).toEqual([{ [BEARER_SCHEME]: [] }]);
    expect(responses(doc, '/test-perm/mine', 'get')[403]).toBeUndefined();
    // x-permission only where the operation's own mode is `permission` (no class-level leak).
    expect(op('/test-perm/mine', 'get')).not.toHaveProperty('x-permission');
    expect(op('/test-perm/open', 'get')).not.toHaveProperty('x-permission');
    expect(op('/test-perm/export', 'post')).toHaveProperty('x-permission', 'customer.export');
    // PermissionGuard's 503 joins the tenant one, with Retry-After.
    const unavailable = responses(doc, '/test-perm', 'get')[503];
    expect(unavailable?.description).toContain(
      permissionResponses('customer.view')[503]!.description,
    );
    expect(unavailable?.headers?.['Retry-After']).toBeDefined();
    expect(op('/test-perm/open', 'get')?.security).toBeUndefined();
    expect(responses(doc, '/test-perm/open', 'get')[401]).toBeUndefined();
    expect(responses(doc, '/test-perm/open', 'get')[403]).toBeUndefined();
  });

  it("leaves the probes' contracts unchanged (no tenant or same-origin answers)", async () => {
    const doc = await createOpenApiDocument();
    expect(Object.keys(responses(doc, '/healthz', 'get'))).toEqual(['200']);
    expect(Object.keys(responses(doc, '/readyz', 'get')).sort()).toEqual(['200', '503']);
  });
});

describe('GET /api/me (S1-08i)', () => {
  it('is an authenticated operation answering the shared MeResponse contract', async () => {
    const doc = await createOpenApiDocument();
    const operation = doc.paths['/me']?.get;
    expect(Object.keys(doc.paths['/me'] ?? {})).toEqual(['get']);
    expect(operation?.operationId).toBe('getMe');
    expect(operation?.security).toEqual([{ [BEARER_SCHEME]: [] }]);
    expect(operation).toHaveProperty(['x-route-access'], 'authenticated');
    expect(operation).not.toHaveProperty('x-permission');
    expect(operation?.parameters ?? []).toEqual([]);
    const answers = operation?.responses ?? {};
    expect(answers[200]).toMatchObject({
      content: { 'application/json': { schema: { $ref: '#/components/schemas/MeResponseDto' } } },
    });
    expect(Object.keys(answers).sort()).toEqual(['200', '401', '404', '503']);
    expect(schemaOf(doc, 'MeResponseDto')?.properties?.permissions).toMatchObject({
      type: 'object',
      additionalProperties: { $ref: '#/components/schemas/ScopeDto' },
    });
  });
});

it('documents the customer list operation and filters', async () => {
  const op = (await createOpenApiDocument()).paths['/customers']?.get;
  expect(op?.operationId).toBe('listCustomers');
  expect(op).toHaveProperty('x-permission', 'customer.view');
  expect(op?.parameters?.map((p) => ('name' in p ? p.name : '')).sort()).toEqual(
    [
      'q',
      'tagId',
      'source',
      'tier',
      'stage',
      'assigneeUserId',
      'branchIds',
      'cursor',
      'limit',
    ].sort(),
  );
});

it('documents the customer profile and the audited full phone reveal (S3-10b)', async () => {
  const doc = await createOpenApiDocument();
  const get = doc.paths['/customers/{id}']?.get;
  expect(get?.operationId).toBe('getCustomer');
  expect(get).toHaveProperty('x-permission', 'customer.view');
  expect(Object.keys(get?.responses ?? {}).sort()).toEqual(['200', '401', '403', '404', '503']);
  expect(Object.keys(doc.paths['/customers/{id}/phone/reveal'] ?? {})).toEqual(['post']);
  const reveal = doc.paths['/customers/{id}/phone/reveal']?.post;
  expect(reveal?.operationId).toBe('revealCustomerPhone');
  expect(reveal).toHaveProperty('x-permission', 'customer.phone.full');
  expect(reveal?.description).toMatch(/customer\.phone_viewed audit row/);
  expect(reveal?.requestBody).toMatchObject({ required: false });
  expect(Object.keys(reveal?.responses ?? {}).sort()).toEqual([
    '200',
    '400',
    '401',
    '403',
    '404',
    '415',
    '503',
  ]);
});

it('documents the tag catalogue, field definitions and tag assignment (S3-10c)', async () => {
  const doc = await createOpenApiDocument();
  const ops = {
    listCustomerTags: [doc.paths['/customer-tags']?.get, 'customer.view'],
    createCustomerTag: [doc.paths['/customer-tags']?.post, 'tenant.settings'],
    updateCustomerTag: [doc.paths['/customer-tags/{id}']?.patch, 'tenant.settings'],
    listCustomerFields: [doc.paths['/customer-fields']?.get, 'customer.view'],
    createCustomerField: [doc.paths['/customer-fields']?.post, 'tenant.settings'],
    updateCustomerField: [doc.paths['/customer-fields/{id}']?.patch, 'tenant.settings'],
    addCustomerTag: [doc.paths['/customers/{id}/tags/{tagId}']?.put, 'customer.edit'],
    removeCustomerTag: [doc.paths['/customers/{id}/tags/{tagId}']?.delete, 'customer.edit'],
  } as const;
  for (const [operationId, [op, permission]] of Object.entries(ops)) {
    expect(op?.operationId).toBe(operationId);
    expect(op).toHaveProperty('x-permission', permission);
    expect(op?.responses).toHaveProperty('403');
  }
  expect(Object.keys(doc.paths['/customer-tags/{id}'] ?? {})).toEqual(['patch']);
  expect(Object.keys(doc.paths['/customers/{id}/tags/{tagId}'] ?? {}).sort()).toEqual([
    'delete',
    'put',
  ]);
  expect(Object.keys(ops.addCustomerTag[0]?.responses ?? {})).toContain('204');
  expect(Object.keys(ops.addCustomerTag[0]?.responses ?? {})).toContain('409');
  expect(Object.keys(ops.createCustomerTag[0]?.responses ?? {})).toContain('201');
  expect(Object.keys(ops.updateCustomerField[0]?.responses ?? {})).toContain('409');
});

it('documents the profile edit and the manual creation (S3-10d)', async () => {
  const doc = await createOpenApiDocument();
  const update = doc.paths['/customers/{id}']?.patch;
  expect(update?.operationId).toBe('updateCustomer');
  expect(update).toHaveProperty('x-permission', 'customer.edit');
  expect(Object.keys(update?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '400', '401', '403', '404', '409']),
  );
  const create = doc.paths['/customers']?.post;
  expect(create?.operationId).toBe('createCustomer');
  expect(create).toHaveProperty('x-permission', 'customer.edit');
  expect(Object.keys(create?.responses ?? {})).toEqual(
    expect.arrayContaining(['201', '400', '401', '403', '404', '409']),
  );
  expect(create?.responses?.['200']).toBeUndefined();
  const conflict = create?.responses?.['409'];
  expect(conflict && 'description' in conflict ? conflict.description : '').toMatch(
    /PHONE_EXISTS.*no id is returned/,
  );
  expect(Object.keys(doc.paths['/customers'] ?? {}).sort()).toEqual(['get', 'post']);
  expect(Object.keys(doc.paths['/customers/{id}'] ?? {}).sort()).toEqual(['get', 'patch']);
});

it('documents customer phone identity writes (S3-11b)', async () => {
  const doc = await createOpenApiDocument();
  const operations = [
    [doc.paths['/customers/{id}/phones']?.post, 'addCustomerPhone', '201'],
    [doc.paths['/customers/{id}/phones/{identityId}']?.put, 'changeCustomerPhone', '200'],
    [doc.paths['/customers/{id}/phones/{identityId}']?.delete, 'removeCustomerPhone', '204'],
  ] as const;
  for (const [op, id, status] of operations) {
    expect(op?.operationId).toBe(id);
    expect(op).toHaveProperty('x-permission', 'customer.edit');
    expect(Object.keys(op?.responses ?? {})).toEqual(
      expect.arrayContaining(
        id === 'removeCustomerPhone'
          ? [status, '401', '403', '404']
          : [status, '400', '401', '403', '404', '409'],
      ),
    );
  }
  const remove = doc.paths['/customers/{id}/phones/{identityId}']?.delete;
  expect(remove?.requestBody).toBeUndefined();
  expect(remove?.responses).not.toHaveProperty('400');
  expect(remove?.responses).not.toHaveProperty('409');
  expect(doc.paths['/customers/{id}/phones']?.post?.description).toContain('201');
});

it('documents the customer merge (S3-11e)', async () => {
  const doc = await createOpenApiDocument();
  expect(Object.keys(doc.paths['/customers/{id}/merge'] ?? {})).toEqual(['post']);
  const op = doc.paths['/customers/{id}/merge']?.post;
  expect(op?.operationId).toBe('mergeCustomers');
  expect(op).toHaveProperty('x-permission', 'customer.edit');
  expect(op?.description).toMatch(/recorded phone duplicate; never by Zalo id\. Not reversible\./);
  expect(Object.keys(op?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '400', '401', '403', '404', '409', '422']),
  );
  expect(op?.responses?.['201']).toBeUndefined();
  const text = (status: string) => {
    const response = op?.responses?.[status];
    return response && 'description' in response ? response.description : '';
  };
  expect(text('409')).toMatch(/CUSTOMER_MERGED.*VERSION_CONFLICT/s);
  expect(text('422')).toMatch(/MERGE_NOT_DUPLICATE.*MERGE_CROSS_BRANCH/s);
  const body = schemaOf(doc, 'MergeCustomerBodyDto');
  expect(body?.required?.slice().sort()).toEqual([
    'keptVersion',
    'mergedCustomerId',
    'mergedVersion',
  ]);
  expect(Object.keys(body?.properties ?? {}).sort()).toEqual([
    'keptVersion',
    'mergedCustomerId',
    'mergedVersion',
  ]);
});

it('documents the recent branch orders route (S25-05a)', async () => {
  const doc = await createOpenApiDocument();
  expect(Object.keys(doc.paths['/orders'] ?? {})).toEqual(['get']);
  const list = doc.paths['/orders']?.get;
  expect(list?.operationId).toBe('listBranchOrders');
  expect(list).toHaveProperty('x-permission', 'customer.view');
  expect(Object.keys(list?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '400', '401', '403']),
  );
  expect(list?.parameters).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: 'branchId', required: true })]),
  );
});

it('documents the customer order routes (S19-03b)', async () => {
  const doc = await createOpenApiDocument();
  expect(Object.keys(doc.paths['/customers/{id}/orders'] ?? {})).toEqual(['get', 'post']);
  const list = doc.paths['/customers/{id}/orders']?.get;
  expect(list?.operationId).toBe('listCustomerOrders');
  expect(list).toHaveProperty('x-permission', 'customer.view');
  expect(Object.keys(list?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '400', '401', '403', '404']),
  );
  const create = doc.paths['/customers/{id}/orders']?.post;
  expect(create?.operationId).toBe('createCustomerOrder');
  expect(create).toHaveProperty('x-permission', 'customer.order');
  expect(Object.keys(create?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '201', '400', '401', '403', '404', '409', '422']),
  );
  expect(create?.parameters).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: false }),
    ]),
  );
  const text = (op: typeof list, status: string) => {
    const response = op?.responses?.[status];
    return response && 'description' in response ? response.description : '';
  };
  expect(text(create, '403')).toMatch(/PERMISSION_DENIED/);
  expect(text(create, '404')).toMatch(/NOT_FOUND/);
  expect(text(create, '422')).toMatch(
    /BRANCH_UNAVAILABLE.*ORDER_SERVICE_UNAVAILABLE.*ORDER_CUSTOMER_MISMATCH.*ORDER_PACKAGE_UNAVAILABLE.*ORDER_PRODUCT_UNAVAILABLE/s,
  );
  expect(text(create, '422')).toMatch(/ORDER_INSUFFICIENT_STOCK/);
  expect(text(create, '409')).toMatch(/ORDER_PACKAGE_ALREADY_SOLD/);
  expect(text(create, '409')).toMatch(/IDEMPOTENCY_KEY_REUSED/);
  expect(Object.keys(doc.paths['/customers/{id}/orders/{oid}/cancel'] ?? {})).toEqual(['post']);
  const cancel = doc.paths['/customers/{id}/orders/{oid}/cancel']?.post;
  expect(cancel?.operationId).toBe('cancelCustomerOrder');
  expect(cancel).toHaveProperty('x-permission', 'customer.order');
  expect(Object.keys(cancel?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '400', '401', '403', '404', '409', '422']),
  );
  expect(cancel?.responses?.['201']).toBeUndefined();
  expect(text(cancel, '422')).toMatch(/PRODUCT_ARCHIVED/);
  expect(text(cancel, '403')).toMatch(/PERMISSION_DENIED/);
  expect(text(cancel, '404')).toMatch(/NOT_FOUND/);
  expect(text(cancel, '409')).toMatch(/ORDER_NOT_EDITABLE/);
});

it('documents the balance adjustment routes (S33-04a)', async () => {
  const doc = await createOpenApiDocument();
  const base = '/customers/{id}/balance-adjustments';
  for (const [path, operationId, statuses] of [
    [base, 'adjustCustomerBalance', ['201', '400', '401', '403', '404', '422']],
    [
      `${base}/{gid}/void`,
      'voidCustomerBalanceAdjustment',
      ['201', '400', '401', '403', '404', '409'],
    ],
  ] as const) {
    expect(Object.keys(doc.paths[path] ?? {})).toEqual(['post']);
    const op = doc.paths[path]?.post;
    expect(op?.operationId).toBe(operationId);
    expect(op).toHaveProperty('x-permission', 'customer.refund');
    expect(Object.keys(op?.responses ?? {})).toEqual(expect.arrayContaining([...statuses]));
  }
  const text = (path: string, status: string) => {
    const response = doc.paths[path]?.post?.responses?.[status];
    return response && 'description' in response ? response.description : '';
  };
  expect(doc.paths[base]?.post?.description).toMatch(/not idempotent/i);
  expect(doc.paths[base]?.post?.description).toMatch(/not revenue/i);
  expect(text(base, '422')).toContain('BRANCH_UNAVAILABLE');
  for (const code of ['GRANT_IN_USE', 'GRANT_ALREADY_CLOSED', 'GRANT_NOT_ADJUSTMENT'])
    expect(text(`${base}/{gid}/void`, '409')).toContain(code);
});

it('documents the customer order return routes (S33-03c, S33-05a)', async () => {
  const doc = await createOpenApiDocument();
  expect(Object.keys(doc.paths['/customers/{id}/orders/{oid}/returns'] ?? {}).sort()).toEqual([
    'get',
    'post',
  ]);
  const read = doc.paths['/customers/{id}/orders/{oid}/returns']?.get;
  expect(read?.operationId).toBe('listCustomerOrderReturns');
  expect(read).toHaveProperty('x-permission', 'customer.view');
  expect(Object.keys(read?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '400', '401', '403', '404']),
  );
  expect(Object.keys(schemaOf(doc, 'OrderReturnListDto')?.properties ?? {}).sort()).toEqual([
    'cancelBlockedBy',
    'items',
    'nextCursor',
    'returned',
  ]);
  expect(Object.keys(schemaOf(doc, 'OrderReturnEntryDto')?.properties ?? {}).sort()).toEqual([
    'actorName',
    'createdAt',
    'handling',
    'id',
    'orderItemId',
    'quantity',
    'reason',
    'valueVnd',
  ]);
  const op = doc.paths['/customers/{id}/orders/{oid}/returns']?.post;
  expect(op?.operationId).toBe('createCustomerOrderReturn');
  expect(op).toHaveProperty('x-permission', 'customer.refund');
  expect(op?.description).toMatch(/total of each line.*never paid out in cash/s);
  expect(op?.parameters).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: true }),
    ]),
  );
  expect(Object.keys(op?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '201', '400', '401', '403', '404', '409', '422']),
  );
  const text = (status: string) => {
    const response = op?.responses?.[status];
    return response && 'description' in response ? response.description : '';
  };
  expect(text('403')).toMatch(/customer\.refund.*PERMISSION_DENIED/s);
  expect(text('404')).toMatch(/NOT_FOUND/);
  for (const code of [
    'ORDER_NOT_EDITABLE',
    'ORDER_RETURN_UNPAID',
    'RETURN_QUANTITY_EXCEEDED',
    'IDEMPOTENCY_KEY_REUSED',
  ])
    expect(text('409')).toContain(code);
  for (const code of [
    'RETURN_ITEM_NOT_FOUND',
    'RETURN_ITEM_NOT_RETURNABLE',
    'RETURN_HANDLING_INVALID',
    'WAREHOUSE_ARCHIVED',
    'PRODUCT_ARCHIVED',
  ])
    expect(text('422')).toContain(code);
  expect(Object.keys(schemaOf(doc, 'OrderReturnDto')?.properties ?? {}).sort()).toEqual([
    'lines',
    'orderId',
    'totalValueVnd',
  ]);
  expect(Object.keys(schemaOf(doc, 'OrderReturnLineDto')?.properties ?? {}).sort()).toEqual([
    'grantId',
    'handling',
    'id',
    'lineNo',
    'orderItemId',
    'quantity',
    'valueVnd',
  ]);
});

it('documents the customer payment routes (S19-04b)', async () => {
  const doc = await createOpenApiDocument();
  expect(Object.keys(doc.paths['/customers/{id}/payments'] ?? {})).toEqual(['get', 'post']);
  expect(Object.keys(doc.paths['/customers/{id}/billing'] ?? {})).toEqual(['get']);
  const reads = {
    listCustomerPayments: doc.paths['/customers/{id}/payments']?.get,
    getCustomerBilling: doc.paths['/customers/{id}/billing']?.get,
  };
  for (const [operationId, op] of Object.entries(reads)) {
    expect(op).toMatchObject({ operationId, 'x-permission': 'customer.view' });
  }
  const record = doc.paths['/customers/{id}/payments']?.post;
  expect(record?.operationId).toBe('recordCustomerPayment');
  expect(record).toHaveProperty('x-permission', 'customer.payment');
  expect(record?.description).toMatch(/not idempotent/);
  expect(JSON.stringify(record?.responses?.['201'])).toContain('RecordedCustomerPaymentDto');
  expect(Object.keys(record?.responses ?? {})).toEqual(
    expect.arrayContaining(['201', '400', '401', '403', '404', '409', '422']),
  );
  expect(record?.responses?.['200']).toBeUndefined();
  const text = (op: typeof record, status: string) => {
    const response = op?.responses?.[status];
    return response && 'description' in response ? response.description : '';
  };
  expect(text(record, '403')).toMatch(/PERMISSION_DENIED/);
  expect(text(record, '404')).toMatch(/NOT_FOUND/);
  expect(text(record, '409')).toMatch(/ORDER_NOT_EDITABLE/);
  expect(text(record, '422')).toMatch(/BRANCH_UNAVAILABLE.*ORDER_CUSTOMER_MISMATCH/s);

  expect(Object.keys(doc.paths['/customers/{id}/payments/{pid}/reverse'] ?? {})).toEqual(['post']);
  const reverse = doc.paths['/customers/{id}/payments/{pid}/reverse']?.post;
  expect(reverse?.operationId).toBe('reverseCustomerPayment');
  expect(reverse).toHaveProperty('x-permission', 'customer.payment');
  expect(reverse?.parameters?.map((p) => ('name' in p ? p.name : ''))).toEqual(['id', 'pid']);
  expect(Object.keys(reverse?.responses ?? {})).toEqual(
    expect.arrayContaining(['201', '400', '401', '403', '404', '409']),
  );
  expect(reverse?.responses?.['200']).toBeUndefined();
  expect(reverse?.responses?.['422']).toBeUndefined();
  expect(text(reverse, '403')).toMatch(/PERMISSION_DENIED/);
  expect(text(reverse, '404')).toMatch(/NOT_FOUND/);
  expect(text(reverse, '409')).toMatch(/PAYMENT_ALREADY_REVERSED.*PAYMENT_NOT_REVERSIBLE/s);
});

it('documents the duplicate list (S3-11f)', async () => {
  const doc = await createOpenApiDocument();
  expect(Object.keys(doc.paths['/customers/duplicates'] ?? {})).toEqual(['get']);
  const op = doc.paths['/customers/duplicates']?.get;
  expect(op?.operationId).toBe('listCustomerDuplicates');
  expect(op).toHaveProperty('x-permission', 'customer.view');
  expect(op?.parameters?.map((p) => ('name' in p ? p.name : ''))).toEqual(['customerId']);
  expect(Object.keys(op?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '400', '401', '403']),
  );
  const side = schemaOf(doc, 'CustomerDuplicateSideDto');
  expect(Object.keys(side?.properties ?? {}).sort()).toEqual(
    ['id', 'name', 'phone', 'version'].sort(),
  );
  expect(JSON.stringify(doc.paths['/customers/duplicates'])).not.toMatch(/bidx/i);
});

it('documents the batch customer lookup (S18-07a)', async () => {
  const doc = await createOpenApiDocument();
  expect(Object.keys(doc.paths['/customers/lookup'] ?? {})).toEqual(['post']);
  const op = doc.paths['/customers/lookup']?.post;
  expect(op?.operationId).toBe('lookupCustomers');
  expect(op).toHaveProperty('x-permission', 'customer.view');
  expect(Object.keys(op?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '400', '401', '403']),
  );
  expect(Object.keys(schemaOf(doc, 'CustomerLookupItemDto')?.properties ?? {}).sort()).toEqual([
    'id',
    'name',
    'phone',
  ]);
});

it('omits primaryBranch and primaryBranchId from customer contracts (S15-07a, ADR 0003 M19)', async () => {
  const doc = await createOpenApiDocument();
  for (const name of [
    'CustomerListItemDto',
    'CustomerDetailDto',
    'CustomerDuplicateSideDto',
    'CreateCustomerBodyDto',
  ]) {
    const schema = schemaOf(doc, name);
    expect(schema, name).toBeDefined();
    for (const key of ['primaryBranch', 'primaryBranchId']) {
      expect(schema?.properties ?? {}, name).not.toHaveProperty(key);
      expect(schema?.required ?? [], name).not.toContain(key);
    }
  }
  expect(doc.components?.schemas).not.toHaveProperty('CustomerBranchDto');
});

it('omits primary branch fields from the inbox response (S15-07c, ADR 0003 M19)', async () => {
  const doc = await createOpenApiDocument();
  const panel = schemaOf(doc, 'ConversationCustomerDto');
  expect(panel).toBeDefined();
  for (const key of ['primaryBranchId', 'primaryBranchName']) {
    expect(panel?.properties ?? {}).not.toHaveProperty(key);
    expect(panel?.required ?? []).not.toContain(key);
  }
});

it('documents the customer timeline (S3-13a)', async () => {
  const doc = await createOpenApiDocument();
  expect(Object.keys(doc.paths['/customers/{id}/timeline'] ?? {})).toEqual(['get']);
  const op = doc.paths['/customers/{id}/timeline']?.get;
  expect(op?.operationId).toBe('getCustomerTimeline');
  expect(op).toHaveProperty('x-permission', 'customer.view');
  expect(op?.description).toMatch(/always masked/);
  expect(op?.parameters?.map((p) => ('name' in p ? p.name : '')).sort()).toEqual(
    ['cursor', 'id', 'kinds', 'limit'].sort(),
  );
  expect(Object.keys(op?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '400', '401', '403', '404']),
  );
  const pageDto = schemaOf(doc, 'CustomerTimelinePageDto');
  expect(Object.keys(pageDto?.properties ?? {}).sort()).toEqual(['items', 'nextCursor']);
  expect(JSON.stringify(pageDto?.properties?.items)).toContain('"propertyName":"kind"');
  const note = schemaOf(doc, 'CustomerNoteTimelineItemDto');
  expect(Object.keys(note?.properties ?? {}).sort()).toEqual(
    ['at', 'author', 'body', 'id', 'kind'].sort(),
  );
});

it('documents customer appointments and the minimal appointment timeline item (S4-07c)', async () => {
  const doc = await createOpenApiDocument();
  const op = doc.paths['/customers/{id}/appointments']?.get;
  expect(op?.operationId).toBe('listCustomerAppointments');
  expect(op).toHaveProperty('x-permission', 'customer.view');
  expect(Object.keys(op?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '401', '403', '404', '422']),
  );
  expect(
    Object.keys(schemaOf(doc, 'CustomerAppointmentsPageDto')?.properties ?? {}).sort(),
  ).toEqual(['items', 'nextCursor']);
  expect(Object.keys(schemaOf(doc, 'AppointmentTimelineItemDto')?.properties ?? {}).sort()).toEqual(
    ['at', 'id', 'kind', 'serviceName', 'source', 'status'],
  );
});

it('documents purchase-order draft write bodies, permissions and problem responses (S8-11a2)', async () => {
  const doc = await createOpenApiDocument();
  for (const [path, method, operationId, status, required] of [
    [
      '/inventory/purchase-orders',
      'post',
      'createPurchaseOrder',
      201,
      ['supplierId', 'warehouseId', 'lines'],
    ],
    ['/inventory/purchase-orders/{id}', 'patch', 'updatePurchaseOrder', 200, ['expectedVersion']],
  ] as const) {
    const op = doc.paths[path]?.[method];
    expect(op?.operationId).toBe(operationId);
    expect(op?.security).toEqual([{ [BEARER_SCHEME]: [] }]);
    expect(op?.requestBody).toMatchObject({
      required: true,
      content: {
        'application/json': {
          schema: { type: 'object', additionalProperties: false, required },
        },
      },
    });
    expect(op?.responses[status]).toMatchObject({
      content: {
        'application/json': {
          schema: { properties: { lineCount: { minimum: 0 }, lines: { type: 'array' } } },
        },
      },
    });
    for (const code of [400, 401, 403, 404, 409, 422])
      expect(op?.responses[code]).toMatchObject({
        content: { 'application/problem+json': expect.any(Object) },
      });
  }
  expect(doc.paths['/inventory/purchase-orders/{id}']?.delete).toBeUndefined();
});

it('documents the purchase-order receipt-lot query and exact result (S8-16c)', async () => {
  const doc = await createOpenApiDocument();
  const path = doc.paths['/inventory/purchase-orders/{id}/receipt-lot'];
  expect(Object.keys(path ?? {})).toEqual(['get']);
  const op = path?.get;
  expect(op?.operationId).toBe('getPurchaseOrderReceiptLot');
  expect(op?.security).toEqual([{ [BEARER_SCHEME]: [] }]);
  expect(op).toHaveProperty('x-permission', 'inventory.manage');
  expect(op?.requestBody).toBeUndefined();
  const parameters = op?.parameters ?? [];
  expect(parameters).toHaveLength(3);
  expect(parameters).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: 'id',
        in: 'path',
        required: true,
        schema: expect.objectContaining({ type: 'string', format: 'uuid' }),
      }),
      expect.objectContaining({
        name: 'productId',
        in: 'query',
        required: true,
        schema: expect.objectContaining({ type: 'string', format: 'uuid' }),
      }),
      expect.objectContaining({
        name: 'lotCode',
        in: 'query',
        required: true,
        schema: expect.objectContaining({ type: 'string', minLength: 1, maxLength: 40 }),
      }),
    ]),
  );
  expect(op?.responses[200]).toMatchObject({
    content: {
      'application/json': { schema: { $ref: '#/components/schemas/PurchaseOrderReceiptLotDto' } },
    },
  });
  const result = schemaOf(doc, 'PurchaseOrderReceiptLotDto');
  expect(Object.keys(result?.properties ?? {}).sort()).toEqual(['exists', 'expiryDate']);
  expect([...(result?.required ?? [])].sort()).toEqual(['exists', 'expiryDate']);
  expect(result?.properties?.exists).toMatchObject({ type: 'boolean' });
  expect(result?.properties?.expiryDate).toMatchObject({
    type: 'string',
    format: 'date',
    nullable: true,
  });
  for (const status of [400, 401, 403, 404, 409, 422, 503])
    expect(op?.responses[status]).toMatchObject({
      content: {
        [PROBLEM_CONTENT_TYPE]: { schema: { $ref: '#/components/schemas/ProblemDto' } },
      },
    });
});

describe('per-user push OpenAPI (S3-14a)', () => {
  it('documents authenticated operations and fixed problem responses', async () => {
    const doc = await createOpenApiDocument();
    for (const [path, method, operationId, status, problems] of [
      // S3-15e2; US-PUSH-07; brainstorm §3.9; invariants 1, 7, 10.
      ['/push/opened', 'post', 'recordPushOpened', 204, [400, 401, 503]],
      ['/push/settings', 'get', 'getPushSettings', 200, [401]],
      ['/push/settings', 'put', 'putPushSettings', 200, [400, 401]],
      ['/push/subscriptions', 'post', 'registerPushSubscription', 200, [400, 401, 409]],
      ['/push/subscriptions', 'get', 'listPushSubscriptions', 200, [401]],
      ['/push/subscriptions/{id}', 'delete', 'deletePushSubscription', 204, [401, 404]],
      ['/push/test', 'post', 'testPushSubscription', 200, [400, 401, 404, 410, 429, 502, 503]],
    ] as const) {
      const op = doc.paths[path]?.[method];
      expect(op?.operationId).toBe(operationId);
      expect(op?.security).toEqual([{ [BEARER_SCHEME]: [] }]);
      expect(op?.responses[status]).toBeDefined();
      for (const code of problems) expect(op?.responses[code]).toBeDefined();
    }
    const cooldown = doc.paths['/push/test']?.post?.responses[429] as
      { headers?: Record<string, { schema?: object }> } | undefined;
    expect(cooldown?.headers?.['Retry-After']?.schema).toEqual({ type: 'integer', minimum: 1 });
    expect(doc.components?.schemas?.['PushSubscriptionDto']).toMatchObject({
      properties: { endpoint: { maxLength: 1024 } },
    });
    expect(Object.keys(DEV_PUSH_MODELS)).toEqual([
      'DevPushSubscriptionKeysDto',
      'DevPushSubscriptionDto',
      'DevPushSubscribeRequestDto',
      'DevPushSubscribeResponseDto',
      'DevPushTestRequestDto',
      'DevPushTestResponseDto',
    ]);
  });
});

it('documents notification settings constraints (S3-14c)', async () => {
  const doc = await createOpenApiDocument();
  const dto = schemaOf(doc, 'NotificationSettingsDto');
  expect(dto?.properties).toMatchObject({
    kindsDisabled: {
      type: 'array',
      maxItems: 9,
      uniqueItems: true,
      items: { type: 'string', enum: [...PUSH_DISABLEABLE_KINDS] },
    },
    quietStart: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', nullable: true },
    quietEnd: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', nullable: true },
  });
  expect(doc.paths['/push/settings']?.put?.requestBody).toMatchObject({
    required: true,
    content: {
      'application/json': { schema: { $ref: '#/components/schemas/NotificationSettingsDto' } },
    },
  });
  expect(schemaOf(doc, 'TenantSettingsDto')?.properties?.pushPrivacy).toMatchObject({
    type: 'boolean',
  });
  expect(schemaOf(doc, 'TenantSettingsUpdateDto')?.properties?.pushPrivacy).toMatchObject({
    type: 'boolean',
  });
});

// S3-15e2; US-PUSH-07; brainstorm §3.9; invariants 1, 7, 10.
it('documents the opened kind enum and metric failure', async () => {
  const doc = await createOpenApiDocument();
  expect(schemaOf(doc, 'PushOpenedRequestDto')?.properties?.kind).toMatchObject({
    type: 'string',
    enum: [...PUSH_SETTING_KINDS],
  });
  expect(doc.paths['/push/opened']?.post?.requestBody).toMatchObject({
    required: true,
    content: {
      'application/json': { schema: { $ref: '#/components/schemas/PushOpenedRequestDto' } },
    },
  });
  const unavailable = (doc.paths['/push/opened']?.post?.responses ?? {}) as Record<
    string,
    { description?: string }
  >;
  expect(unavailable[503]?.description).toContain('PUSH_METRIC_UNAVAILABLE');
});

it('documents staff appointment writes and idempotency header', async () => {
  const doc = await createOpenApiDocument();
  expect(doc.paths['/appointments']?.post?.operationId).toBe('createAppointment');
  expect(doc.paths['/appointments/{id}']?.patch?.operationId).toBe('updateAppointment');
  expect(doc.paths['/appointments']?.post?.parameters).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: true }),
    ]),
  );
});

it('documents the walk-in write, its permission and idempotency header (S30-02a)', async () => {
  const doc = await createOpenApiDocument();
  expect(Object.keys(doc.paths['/customers/{id}/walk-in'] ?? {})).toEqual(['post']);
  const walkIn = doc.paths['/customers/{id}/walk-in']?.post;
  expect(walkIn?.operationId).toBe('createCustomerWalkIn');
  expect(walkIn).toHaveProperty('x-permission', 'appointment.create');
  expect(walkIn?.parameters).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'id', in: 'path', required: true }),
      expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: true }),
    ]),
  );
  expect(walkIn?.requestBody).toMatchObject({
    required: true,
    content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateWalkInDto' } } },
  });
  // The customer comes from the path only.
  const body = schemaOf(doc, 'CreateWalkInDto');
  expect(body?.properties).not.toHaveProperty('customerId');
  expect([...(body?.required ?? [])].sort()).toEqual(['branchId', 'finish', 'serviceId']);
  expect(Object.keys(walkIn?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '403', '404', '409', '422']),
  );
});

it('documents opening a Zalo conversation from a customer, without any uid (S34-01b)', async () => {
  const doc = await createOpenApiDocument();
  const accounts = doc.paths['/customers/{id}/zalo-accounts'];
  const conversations = doc.paths['/customers/{id}/conversations'];
  expect(Object.keys(accounts ?? {})).toEqual(['get']);
  expect(Object.keys(conversations ?? {})).toEqual(['post']);
  expect(accounts?.get?.operationId).toBe('listCustomerZaloAccounts');
  expect(conversations?.post?.operationId).toBe('openCustomerConversation');
  for (const operation of [accounts?.get, conversations?.post])
    expect(operation).toHaveProperty('x-permission', 'customer.view');
  expect(Object.keys(accounts?.get?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '401', '403', '404']),
  );
  expect(Object.keys(conversations?.post?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '400', '401', '403', '404', '409']),
  );
  expect(conversations?.post?.responses).not.toHaveProperty('201');
  for (const name of Object.keys(OUTREACH_MODELS)) {
    const schema = schemaOf(doc, name);
    expect(schema?.properties).toBeDefined();
    expect(schema?.properties).not.toHaveProperty('uid');
  }
});

it('documents the staff phone lookup, without any uid or globalId (S34-02b)', async () => {
  const doc = await createOpenApiDocument();
  const path = doc.paths['/customers/zalo-lookups'];
  expect(Object.keys(path ?? {})).toEqual(['post']);
  expect(path?.post?.operationId).toBe('lookupCustomerZalo');
  expect(path?.post).toHaveProperty('x-permission', 'customer.view');
  expect(Object.keys(path?.post?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '400', '401', '403', '404', '409']),
  );
  expect(path?.post?.responses).not.toHaveProperty('201');
  for (const name of Object.keys(PHONE_LOOKUP_MODELS)) {
    const schema = schemaOf(doc, name);
    expect(schema?.properties).toBeDefined();
    expect(schema?.properties).not.toHaveProperty('uid');
    expect(schema?.properties).not.toHaveProperty('globalId');
  }
  expect(schemaOf(doc, 'CustomerZaloLookupBodyDto')?.required).toEqual(['channelAccountId']);
  const accounts = doc.paths['/customers/zalo-lookups/accounts'];
  expect(Object.keys(accounts ?? {})).toEqual(['get']);
  expect(accounts?.get?.operationId).toBe('listZaloLookupAccounts');
  expect(accounts?.get).toHaveProperty('x-permission', 'customer.view');
  const confirm = doc.paths['/customers/zalo-lookups/confirm'];
  expect(Object.keys(confirm ?? {})).toEqual(['post']);
  expect(confirm?.post?.operationId).toBe('confirmCustomerZaloLookup');
  expect(confirm?.post).toHaveProperty('x-permission', 'customer.view');
  expect(Object.keys(confirm?.post?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '400', '401', '403', '404', '409']),
  );
  expect(confirm?.post?.responses).not.toHaveProperty('201');
  expect(schemaOf(doc, 'ConfirmCustomerZaloLookupBodyDto')?.required).toEqual(['lookupId']);
});

it('documents shift swap list query parameters (S5-06c)', async () => {
  const doc = await createOpenApiDocument();
  const operation = doc.paths['/branches/{branchId}/shift-swaps']?.get;
  expect(operation?.operationId).toBe('listShiftSwapRequests');
  expect(operation?.parameters).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        in: 'query',
        name: 'from',
        required: true,
        schema: { type: 'string', format: 'date' },
      }),
      expect.objectContaining({
        in: 'query',
        name: 'to',
        required: true,
        schema: { type: 'string', format: 'date' },
      }),
      expect.objectContaining({
        in: 'query',
        name: 'status',
        required: false,
        schema: { type: 'string', enum: ['pending', 'approved', 'rejected', 'cancelled'] },
      }),
    ]),
  );
});
