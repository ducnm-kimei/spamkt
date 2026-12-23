// apps/api process entry: `node dist/main.js` (runtime image) and the dev image's SWC command on
// src/main.ts. It always starts the process of its APP_ROLE (the HTTP server, or the worker: relay
// + job processors, no port); tests import main() and createApp() from app.module.ts instead, so
// there is no "is this the entry?" guard that could silently do nothing.
// S28-06, S32-07: the schedulers are added here, not in createApp, so no test app ticks them.
import { createApp, main } from './app.module.js';
import { CustomerBalanceExpirySchedulerModule } from './modules/platform/scheduler/customer-balance-expiry-scheduler.module.js';
import { PastDueSchedulerModule } from './modules/platform/scheduler/past-due-scheduler.module.js';

await main({
  build: (config, logger) =>
    createApp(config, logger, [
      PastDueSchedulerModule.forRoot(),
      CustomerBalanceExpirySchedulerModule.forRoot(),
    ]),
});
