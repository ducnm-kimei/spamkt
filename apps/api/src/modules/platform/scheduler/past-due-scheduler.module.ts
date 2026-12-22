// S28-06: wiring of the past-due scheduler. Added by main.ts to the api process only (not by
// createApp, so test apps never tick).
import { type DynamicModule, Module } from '@nestjs/common';
import { enqueueAppointmentPastDue } from '../../booking/appointment-past-due.job.js';
import {
  AppointmentPastDueScheduler,
  createPastDueLogger,
  listAllTenantIds,
  type PastDueTickDeps,
} from './appointment-past-due.scheduler.js';

@Module({})
export class PastDueSchedulerModule {
  static forRoot(
    deps: PastDueTickDeps = {
      listTenants: listAllTenantIds,
      enqueueFor: enqueueAppointmentPastDue,
    },
    intervalMs = 60_000,
  ): DynamicModule {
    return {
      module: PastDueSchedulerModule,
      providers: [
        {
          provide: AppointmentPastDueScheduler,
          useFactory: () =>
            new AppointmentPastDueScheduler(deps, intervalMs, createPastDueLogger('info')),
        },
      ],
    };
  }
}
