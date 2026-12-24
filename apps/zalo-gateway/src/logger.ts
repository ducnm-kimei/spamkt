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
import { SYNC_CAUSES, SYNC_STAGES } from './channel/sync-diag.js';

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
  contactsSynced: 'contacts.synced', // S15-15c: counts and completeness only
  contactsSyncFailed: 'contacts.sync_failed', // S15-15c: its stable code only
  messagesSynced: 'messages.synced', // phone sync (syncMessages): counts only
  messagesSyncFailed: 'messages.sync_failed', // its stable code only
  messagesSyncProgress: 'messages.sync_progress', // conversations done and stored counts
  messagesSyncResumed: 'messages.sync_resumed', // a dropped sync going on: attempt and counts
  messagesSyncDiag: 'messages.sync_diag', // stage, counters, sizes and fixed codes only
  contactsHistoryPulled: 'contacts.history_pulled', // S15-15d: group/message/failure counts only
} as const;
export type GatewayLogMessage = (typeof GATEWAY_LOG)[keyof typeof GATEWAY_LOG];

/** `code`: a constant (`PROBE_TIMEOUT`) or numeric SDK code; `closeCode`: 1006, 3000, 3003... */
export type GatewayLogFields = Pick<
  LogFields,
  'requestId' | 'tenantId' | 'code' | 'durationMs' | 'count' | 'variables' | 'err'
> & {
  channelAccountId?: string;
  state?: SessionState;
  closeCode?: number;
  sdkCode?: number; // the SDK's numeric error code, never its text
  attempt?: number;
  users?: number;
  aliases?: number;
  withNumber?: number; // contacts whose friend-list entry has a usable number (a count)
  aliasesIncomplete?: boolean;
  groups?: number;
  dropped?: number;
  gone?: number;
  avatars?: number;
  avatarsFailed?: number;
  usersComplete?: boolean;
  groupsComplete?: boolean;
  messages?: number;
  failed?: number;
  conversations?: number;
  ingested?: number;
  skipped?: number;
  errors?: number;
  stage?: string;
  cause?: string;
  deviceStatus?: number;
  cmd?: number;
  outBytes?: number;
  inBytes?: number;
};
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
    code: {
      oneOf: [
        'not_connected',
        'busy',
        'contacts_failed',
        'sync_messages_failed',
        'sync_unsupported',
        'sync_incompatible',
        'sync_refused',
        'sync_sdk_failed',
        'sync_ingest_failed',
      ],
      fallback: 'code',
    },
    closeCode: { int: [1000, 4999] },
    sdkCode: { int: [-1_000_000, 1_000_000] },
    attempt: { int: [0, 10_000] },
    users: { int: [0, 30_000] },
    aliases: { int: [0, 30_000] },
    withNumber: { int: [0, 30_000] },
    aliasesIncomplete: { oneOf: [true, false] },
    groups: { int: [0, 5_000] },
    dropped: 'count',
    gone: 'count',
    avatars: 'count',
    avatarsFailed: 'count',
    usersComplete: { oneOf: [true, false] },
    groupsComplete: { oneOf: [true, false] },
    messages: 'count',
    failed: 'count',
    conversations: 'count',
    ingested: 'count',
    skipped: 'count',
    errors: 'count',
    stage: { oneOf: SYNC_STAGES },
    cause: { oneOf: SYNC_CAUSES },
    deviceStatus: { int: [0, 1_000] },
    cmd: { int: [0, 65_535] },
    outBytes: 'count',
    inBytes: 'count',
    durationMs: 'durationMs',
    count: 'count',
    variables: 'variables',
    err: 'err',
  },
  scope: ['tenantId', 'channelAccountId'],
};

export const createGatewayLogger = (level: LogLevel, destination?: DestinationStream) =>
  createLogger<GatewayLogMessage, GatewayLogFields, ScopeFields>(level, destination, SPEC);
