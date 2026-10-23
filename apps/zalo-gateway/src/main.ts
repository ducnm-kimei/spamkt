// apps/zalo-gateway: the only workspace allowed to import zca-js (CLAUDE.md invariant 5, ADR 0001).
// S0-01c ships an inert skeleton so the workspace, its checks and its image exist. It has no Zalo
// SDK, opens no session, makes no network call and never reports a session state. S0-10 adds the
// supervisor and one child process per Zalo account (ADR 0001).
import { isDirectRun } from './entry.js';

export const GATEWAY_MODE = 'inert';

export interface GatewayReport {
  service: 'zalo-gateway';
  mode: typeof GATEWAY_MODE;
  /** Zalo sessions held by this process. Always 0 until S0-10. */
  sessions: 0;
  message: string;
}

export function gatewayReport(): GatewayReport {
  return {
    service: 'zalo-gateway',
    mode: GATEWAY_MODE,
    sessions: 0,
    message: 'Skeleton only: no Zalo session is started (S0-10). Exiting.',
  };
}

/** Writes one JSON line describing the inert state and returns the process exit code. */
// eslint-disable-next-line output/no-process-write -- the inert skeleton prints its one JSON report line; S0-10 moves the gateway onto the logger
export function main(write: (line: string) => void = (line) => process.stdout.write(line)): number {
  write(`${JSON.stringify(gatewayReport())}\n`);
  return 0;
}

// Run only when executed directly (`node dist/main.js`), so importing has no side effects.
if (isDirectRun(process.argv[1], import.meta.url)) {
  process.exitCode = main();
}
