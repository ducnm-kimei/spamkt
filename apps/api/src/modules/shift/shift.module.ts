import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { ShiftTemplateController } from './shift-template.controller.js';
import { ShiftTemplateService } from './shift-template.service.js';
import { ShiftController } from './shift.controller.js';
import { ShiftService } from './shift.service.js';
import { TimeOffController } from './time-off.controller.js';
import { TimeOffDecisionService } from './time-off-decision.service.js';
import { TimeOffService } from './time-off.service.js';
import { ShiftSwapController } from './shift-swap.controller.js';
import { ShiftSwapService } from './shift-swap.service.js';
import { OwnScheduleController } from './own-schedule.controller.js';
import { OwnScheduleService } from './own-schedule.service.js';

@Module({
  imports: [AuditModule, RbacModule],
  controllers: [
    ShiftTemplateController,
    ShiftController,
    TimeOffController,
    ShiftSwapController,
    OwnScheduleController,
  ],
  providers: [
    ShiftTemplateService,
    ShiftService,
    TimeOffService,
    TimeOffDecisionService,
    ShiftSwapService,
    OwnScheduleService,
  ],
})
export class ShiftModule {}
