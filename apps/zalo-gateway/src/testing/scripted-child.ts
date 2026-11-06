// TEST ONLY (S2-19e): the production session child (session/child.ts runChild: IPC, Redis, raw
// recovery, Ingress, lifecycle) with the scripted SDK of scripted-zca.ts instead of Zalo. Forked by
// apps/api/test/soak/gateway-no-loss.serial.test.ts under the development loader, as the supervisor
// forks child.ts; never built (tsconfig.build.json excludes testing/), so the gateway image has no
// such mode. Inert on import, like child.ts. The state file comes from env SCRIPTED_ZCA_STATE.
import { isDirectRun } from '../entry.js';
import { createGatewayLogger, GATEWAY_LOG } from '../logger.js';
import { runChild } from '../session/child.js';
import { CHILD_EXIT } from '../session/worker.js';
import { scriptedSdk } from './scripted-zca.js';

if (isDirectRun(process.argv[1], import.meta.url)) {
  const stateFile = process.env.SCRIPTED_ZCA_STATE;
  if (!stateFile) {
    createGatewayLogger('info').error(GATEWAY_LOG.sessionExit, { code: 'SCRIPTED_STATE_MISSING' });
    process.exit(CHILD_EXIT.blocked);
  }
  runChild(process, process.env, { sdk: scriptedSdk(stateFile) });
}
