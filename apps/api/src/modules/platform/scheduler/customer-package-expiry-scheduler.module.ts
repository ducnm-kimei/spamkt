// S31-04: wiring of the package expiry scheduler. Added by main.ts to the api process only (not by
// createApp, so test apps never tick).
import { type DynamicModule, Module } from '@nestjs/common';
import { enqueueCustomerPackageExpiry } from '../../customer/packages/customer-package-expiry.job.js';
import { listAllTenantIds } from './appointment-past-due.scheduler.js';
import {
  createPackageExpiryLogger,
  CustomerPackageExpiryScheduler,
  type PackageExpiryTickDeps,
} from './customer-package-expiry.scheduler.js';

@Module({})
export class CustomerPackageExpirySchedulerModule {
  static forRoot(
    deps: PackageExpiryTickDeps = {
      listTenants: listAllTenantIds,
      enqueueFor: enqueueCustomerPackageExpiry,
      now: Date.now,
    },
    intervalMs = 60_000,
  ): DynamicModule {
    return {
      module: CustomerPackageExpirySchedulerModule,
      providers: [
        {
          provide: CustomerPackageExpiryScheduler,
          useFactory: () =>
            new CustomerPackageExpiryScheduler(deps, intervalMs, createPackageExpiryLogger('info')),
        },
      ],
    };
  }
}
