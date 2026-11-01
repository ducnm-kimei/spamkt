// Audit trail read API (S1-23a): GET /api/audit-logs, mounted by createApp with the request guards.
import { Module } from '@nestjs/common';
import { AuditLogController } from './audit-log.controller.js';

@Module({ controllers: [AuditLogController] })
export class AuditLogModule {}
