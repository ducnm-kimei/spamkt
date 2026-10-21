// Audit log (CLAUDE.md invariant 8): feature modules import AuditModule and inject AuditWriter,
// then call record(tx, entry) inside their own withTenant transaction. No controller: reading the
// audit log is a later task.
import { Module } from '@nestjs/common';
import { AuditWriter } from './audit-writer.js';

@Module({
  providers: [AuditWriter],
  exports: [AuditWriter],
})
export class AuditModule {}
