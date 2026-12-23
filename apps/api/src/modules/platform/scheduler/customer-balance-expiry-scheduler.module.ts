// S32-07: wiring of the grant expiry scheduler. Added by main.ts to the api process only (not by
// createApp, so test apps never tick).
import { type DynamicModule, Module } from '@nestjs/common';
import { enqueueCustomerBalanceExpiry } from '../../customer/billing/customer-balance-expiry.job.js';
import { listAllTenantIds } from './appointment-past-due.scheduler.js';
import {
  type BalanceExpiryTickDeps,
  createBalanceExpiryLogger,
  CustomerBalanceExpiryScheduler,
} from './customer-balance-expiry.scheduler.js';

@Module({})
export class CustomerBalanceExpirySchedulerModule {
  static forRoot(
    deps: BalanceExpiryTickDeps = {
      listTenants: listAllTenantIds,
      enqueueFor: enqueueCustomerBalanceExpiry,
      now: Date.now,
    },
    intervalMs = 60_000,
  ): DynamicModule {
    return {
      module: CustomerBalanceExpirySchedulerModule,
      providers: [
        {
          provide: CustomerBalanceExpiryScheduler,
          useFactory: () =>
            new CustomerBalanceExpiryScheduler(deps, intervalMs, createBalanceExpiryLogger('info')),
        },
      ],
    };
  }
}
