// Audit log (CLAUDE.md invariant 8): feature modules import AuditModule and inject AuditWriter,
// then call record(tx, entry) inside their own withTenant transaction. AuditLogController (S1-23a)
// reads the trail: GET /api/audit-logs for audit.view.
import { Module } from '@nestjs/common';
import { AuditWriter } from './audit-writer.js';

@Module({
  providers: [AuditWriter],
  exports: [AuditWriter],
})
export class AuditModule {}
