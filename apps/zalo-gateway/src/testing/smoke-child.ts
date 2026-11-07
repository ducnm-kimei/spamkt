// DEV/TEST ONLY (S2-21d): the production session child (session/child.ts runChild) with the
// file-driven SDK of smoke-zca.ts instead of Zalo, for `make smoke-zalo`. The supervisor forks this
// module instead of session/child.ts only when the gateway configuration has ZALO_SCRIPTED_SDK_DIR,
// which config.ts refuses in production; never built (tsconfig.build.json excludes testing/), so
// the runtime image has neither this file nor the mode. Inert on import, like child.ts.
import { join } from 'node:path';
import { scopeId } from '../config.js';
import { isDirectRun } from '../entry.js';
import { createGatewayLogger, GATEWAY_LOG } from '../logger.js';
import { runChild } from '../session/child.js';
import { CHILD_EXIT } from '../session/worker.js';
import { smokeSdk } from './smoke-zca.js';

if (isDirectRun(process.argv[1], import.meta.url)) {
  const dir = process.env.ZALO_SCRIPTED_SDK_DIR;
  const account = scopeId.safeParse(process.argv[3]).data;
  if (!dir || !account || process.env.NODE_ENV === 'production') {
    createGatewayLogger('info').error(GATEWAY_LOG.sessionExit, { code: 'SCRIPTED_SDK_REFUSED' });
    process.exit(CHILD_EXIT.blocked);
  }
  const log = createGatewayLogger('info');
  const report = (code: string) => log.warn(GATEWAY_LOG.sessionError, { code });
  runChild(process, process.env, { sdk: smokeSdk(join(dir, account), report) });
}
