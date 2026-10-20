// The gateway's only logger (invariant 7): its own allowlist on @spamkt/logger, service
// `zalo-gateway`. Lines hold message constants, validated scope, session state, stable and close
// codes and counters; never cookies, credentials, phones, message text, raw Zalo payloads or SDK
// error text (an error keeps its type and code only).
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
  sessionState: 'session.state',
  credentialsSaved: 'session.credentials_saved',
  credentialsRejected: 'session.credentials_rejected',
  childExited: 'supervisor.child_exited',
  childRestartScheduled: 'supervisor.child_restart_scheduled',
  ipcRejected: 'ipc.rejected',
} as const;
export type GatewayLogMessage = (typeof GATEWAY_LOG)[keyof typeof GATEWAY_LOG];

/** `code`: a constant (`PROBE_TIMEOUT`) or numeric SDK code; `closeCode`: 1006, 3000, 3003... */
export type GatewayLogFields = Pick<
  LogFields,
  'requestId' | 'tenantId' | 'code' | 'durationMs' | 'count' | 'variables' | 'err'
> & { channelAccountId?: string; state?: SessionState; closeCode?: number; attempt?: number };
type ScopeFields = Pick<GatewayLogFields, 'tenantId' | 'channelAccountId'>;
export type GatewayLogger = ServiceLogger<GatewayLogMessage, GatewayLogFields, ScopeFields>;

const SPEC: LogSpec<GatewayLogMessage, GatewayLogFields> = {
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
};

export const createGatewayLogger = (level: LogLevel, destination?: DestinationStream) =>
  createLogger<GatewayLogMessage, GatewayLogFields, ScopeFields>(level, destination, SPEC);
