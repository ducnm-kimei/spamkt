// Architecture test for the single send path (CLAUDE.md invariant 6, S2-14): the core's send
// processor is the only producer of gateway send commands and the gateway's SendCommandServer the
// only consumer. The key builders and the `zalo:send:` keyspace stay in the three files of that path,
// the core client is imported only by the send processor, and in the gateway only the command
// server (plus the documented exceptions) calls the supervisor's send. Reads sources from disk.
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const EXT = '{ts,tsx,mts,cts,js,jsx,mjs,cjs}';
const EXCLUDE = ['**/node_modules', '**/node_modules/**', '**/dist/**', '**/.next/**'];
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const sources = (pattern: string, tests = false) =>
  globSync(pattern, { cwd: root, exclude: EXCLUDE })
    .map((file) => file.split('\\').join('/'))
    .filter((file) => tests || !TEST_FILE.test(file))
    .sort();
const read = (file: string) => readFileSync(`${root}/${file}`, 'utf8');

/** The send-path keyspace: its key builders, the command prefix and the literal key prefix. */
const KEYSPACE =
  /\b(?:zaloSendCommandKey|zaloSendClaimKey|zaloSendReplyKey|ZALO_SEND_COMMAND_PREFIX)\b|zalo:send:/;
const KEYSPACE_FILES = [
  'apps/api/src/modules/chat/send/gateway-client.ts',
  'apps/zalo-gateway/src/supervisor/send-server.ts',
  'packages/shared/src/zalo-streams.ts',
];
/** Any static, dynamic or re-export import of the core gateway client. */
const CLIENT_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"`][^'"`]*\/gateway-client(?:\.[cm]?[jt]s)?['"`]/;
const CLIENT_IMPORTERS = ['apps/api/src/modules/chat/send/send.processor.ts'];
/** A call (or hand-out) of the gateway supervisor's send. */
const SUPERVISOR_SEND =
  /supervisor\.send\s*\(|\.send\.bind\(\s*supervisor\s*\)|\bsend:\s*supervisor\.send\b/;
const SUPERVISOR_SEND_FILES = [
  'apps/zalo-gateway/src/supervisor/send-server.ts', // the only production caller
  'apps/zalo-gateway/src/supervisor/runtime.ts', // binds it onto the DB runtime's facade
  'apps/zalo-gateway/src/main.ts', // type picks only (Pick<Supervisor, ... 'send'>)
  // Dev-only exception: the development page (NODE_ENV=development and ZALO_DEV_HTTP=true), still
  // rate-limited by the child's lane. To be removed once the inbox sends through the core.
  'apps/zalo-gateway/src/dev/server.ts',
];
const offenders = (files: string[], pattern: RegExp, allowed: string[]) =>
  files.filter((file) => pattern.test(read(file)) && !allowed.includes(file));

describe('single send path', () => {
  const runtime = sources(`{apps,packages}/**/src/**/*.${EXT}`);

  it('finds the sources it guards', () => {
    expect(runtime).toEqual(expect.arrayContaining(KEYSPACE_FILES));
  });

  it('keeps the send keyspace in the contract, the core client and the gateway server', () => {
    expect(offenders(runtime, KEYSPACE, KEYSPACE_FILES)).toEqual([]);
  });

  it('lets only the send processor import the core gateway client', () => {
    expect(offenders(runtime, CLIENT_IMPORT, CLIENT_IMPORTERS)).toEqual([]);
  });

  it('calls the supervisor send only from the command server and the documented exceptions', () => {
    const gateway = runtime.filter((file) => file.startsWith('apps/zalo-gateway/src/'));
    expect(gateway.length).toBeGreaterThan(0);
    expect(offenders(gateway, SUPERVISOR_SEND, SUPERVISOR_SEND_FILES)).toEqual([]);
  });

  it('keeps every send-path name out of apps/web, tests included', () => {
    const web = sources(`apps/web/**/*.${EXT}`, true);
    expect(web.length).toBeGreaterThan(0);
    const names = new RegExp(`${KEYSPACE.source}|gateway-client|sendThroughGateway`);
    expect(offenders(web, names, [])).toEqual([]);
  });

  it('the matchers flag synthetic offending sources', () => {
    const offending = [
      [KEYSPACE, "import { zaloSendClaimKey } from '@spamkt/shared';"],
      [KEYSPACE, "const key = 'zalo:send:cmd:' + id;"],
      [KEYSPACE, 'redis.rpush(ZALO_SEND_COMMAND_PREFIX + id, payload);'],
      [CLIENT_IMPORT, "import { sendThroughGateway } from './send/gateway-client.js';"],
      [CLIENT_IMPORT, "export * from '../chat/send/gateway-client.ts';"],
      [CLIENT_IMPORT, "const m = await import('./gateway-client.js');"],
      [SUPERVISOR_SEND, 'await this.#supervisor.send(command, attempt);'],
      [SUPERVISOR_SEND, 'const go = deps.send.bind(supervisor);'],
      [SUPERVISOR_SEND, 'return { send: supervisor.send };'],
    ] as const;
    for (const [pattern, code] of offending) expect(pattern.test(code), code).toBe(true);
    const harmless = [
      [KEYSPACE, "const key = zaloEventsStreamKey(id); // 'zalo:events:'"],
      [CLIENT_IMPORT, "import { x } from './gateway-clients.js';"],
      [SUPERVISOR_SEND, "type S = Pick<Supervisor, 'start' | 'send'>;"],
    ] as const;
    for (const [pattern, code] of harmless) expect(pattern.test(code), code).toBe(false);
  });
});
