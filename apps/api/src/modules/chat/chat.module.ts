// S2-13: HTTP inbox read API (conversation list, counters, detail); phase c adds media storage.
import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { InboxController } from './inbox.controller.js';
import { InboxService } from './inbox.service.js';

@Module({
  imports: [AuditModule, RbacModule],
  controllers: [InboxController],
  providers: [
    {
      provide: InboxService,
      inject: [AuditWriter],
      useFactory: (audit: AuditWriter) => new InboxService(audit),
    },
  ],
})
export class ChatModule {}
