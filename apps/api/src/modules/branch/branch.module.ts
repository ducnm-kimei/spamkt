// Branch API (S1-12c): scoped list/detail and profile edit. Create/archive follow in S1-12d.
import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { BranchController } from './branch.controller.js';
import { BranchService } from './branch.service.js';

@Module({
  imports: [AuditModule],
  controllers: [BranchController],
  providers: [BranchService],
})
export class BranchModule {}
