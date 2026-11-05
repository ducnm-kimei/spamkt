// The gateway's only logger (invariant 7): an allowlist of constants, scope, state, codes and
// counters; never cookies, credentials, phones, message text, Zalo payloads or SDK error text.
import {
  createLogger,
  type DestinationStream,
  type LogFields,
  type LogLevel,
  type LogSpec,
  type ServiceLogger,
} from '@spamkt/logger';
import { SESSION_STATES, type SessionState } from '@spamkt/shared';

export const GATEWAY_LOG = {
  configInvalid: 'gateway.config_invalid',
  started: 'gateway.started',
  startFailed: 'gateway.start_failed', // its stable code only (main.ts)
  stopped: 'gateway.stopped', // STOPPED, STOP_FAILED, STOP_TIMEOUT or STOP_FORCED, with durationMs
  sessionState: 'session.state',
  credentialsSaved: 'session.credentials_saved',
  credentialsRejected: 'session.credentials_rejected',
  streamTrim: 'stream.trim', // status code and trimmed entry count only
  sessionError: 'session.error', // a child's stable diagnostic code (worker.ts)
  sessionExit: 'session.exit', // the child's exit kind and code
  childExited: 'supervisor.child_exited',
  childRestartScheduled: 'supervisor.child_restart_scheduled',
  reconcile: 'supervisor.reconcile',
  ipcRejected: 'ipc.rejected',
  devHttpStarted: 'dev_http.started', // the development QR/send server (dev/server.ts)
  devHttpRejected: 'dev_http.rejected', // a refused request: its stable code only
  sendCommand: 'send.command', // a core send command: its stable code, account, attempt
} as const;
export type GatewayLogMessage = (typeof GATEWAY_LOG)[keyof typeof GATEWAY_LOG];

/** `code`: a constant (`PROBE_TIMEOUT`) or numeric SDK code; `closeCode`: 1006, 3000, 3003... */
export type GatewayLogFields = Pick<
  LogFields,
  'requestId' | 'tenantId' | 'code' | 'durationMs' | 'count' | 'variables' | 'err'
> & { channelAccountId?: string; state?: SessionState; closeCode?: number; attempt?: number };
type ScopeFields = Pick<GatewayLogFields, 'tenantId' | 'channelAccountId'>;
export type GatewayLogger = ServiceLogger<GatewayLogMessage, GatewayLogFields, ScopeFields>;

const SPEC: LogSpec<GatewayLogMessage, GatewayLogFields, ScopeFields> = {
  service: 'zalo-gateway',
  messages: Object.values(GATEWAY_LOG),
  fields: {
    requestId: 'requestId',
    tenantId: 'uuid',
    channelAccountId: 'uuid',
    state: { oneOf: SESSION_STATES },
    code: 'code',
    closeCode: { int: [1000, 4999] },
    attempt: { int: [0, 10_000] },
    durationMs: 'durationMs',
    count: 'count',
    variables: 'variables',
    err: 'err',
  },
  scope: ['tenantId', 'channelAccountId'],
};

export const createGatewayLogger = (level: LogLevel, destination?: DestinationStream) =>
  createLogger<GatewayLogMessage, GatewayLogFields, ScopeFields>(level, destination, SPEC);
