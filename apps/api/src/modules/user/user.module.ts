// Staff management API (S1-13): scoped list and detail (S1-13c). Writes follow in later PRs.
import { Module } from '@nestjs/common';
import { RbacModule } from '../rbac/rbac.module.js';
import { StaffReadController } from './staff-read.controller.js';

@Module({ imports: [RbacModule], controllers: [StaffReadController] })
export class UserModule {}
