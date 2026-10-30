// Branch API (S1-12c): scoped list/detail and profile edit. Create/archive (S1-12d) go through PermissionChanges.
import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { BranchController } from './branch.controller.js';
import { BranchService } from './branch.service.js';

@Module({
  imports: [AuditModule, RbacModule],
  controllers: [BranchController],
  providers: [BranchService],
})
export class BranchModule {}
