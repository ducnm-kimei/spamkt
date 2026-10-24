// The development source loader (merged earlier, verified here, not replaced): Node runs the gateway
// from TypeScript with `--conditions=@spamkt/source --import @swc-node/register/esm-register`, as
// the dev script and the dev image do. Source imports use `.js` specifiers (ipc.ts →
// ../config.js, @spamkt/shared → its .ts source), and a forked session child inherits the loader
// through process.execArgv (ADR 0001: one child process per account), so it imports the same
// sources without being given any flag.
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';

const gateway = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(join(gateway, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};
/** The flags of `npm run dev` between `node` and `--watch`. */
const LOADER = manifest.scripts
  .dev!.replace(/^node /, '')
  .split(' --watch')[0]!
  .split(' ');
const ipcUrl = pathToFileURL(join(gateway, 'src/session/ipc.ts')).href;
const SCOPE = {
  tenantId: '0199f000-0000-7000-8000-000000000001',
  channelAccountId: '0199f000-0000-7000-8000-0000000000a1',
};

/** Two Node processes, each compiling the sources with SWC on first import: seconds under load. Run
 * async (never blocking the worker), the child killed past CHILD_MS, the test bounded just above. */
const CHILD_MS = 60_000;
const CHILD_TEST_MS = CHILD_MS + 5_000;

const dir = mkdtempSync(join(tmpdir(), 'gateway-runtime-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const parent = join(dir, 'parent.mjs');
writeFileSync(
  parent,
  `import { fork } from 'node:child_process';
const [ipcUrl, childPath, scopeJson] = process.argv.slice(2);
const scope = JSON.parse(scopeJson);
const ipc = await import(ipcUrl);
const own = ipc.parseSupervisorMessage({ type: 'stop', ...scope }, scope).type;
const child = fork(childPath, [ipcUrl, scopeJson]);
child.on('message', (m) => console.log(JSON.stringify({ parent: own, child: m })));
child.on('exit', (code) => { process.exitCode = code ?? 1; });
`,
);
const child = join(dir, 'child.mjs');
writeFileSync(
  child,
  `const [ipcUrl, scopeJson] = process.argv.slice(2);
const scope = JSON.parse(scopeJson);
const ipc = await import(ipcUrl);
const message = { type: 'qr_cleared', ...scope, reason: 'scanned' };
const type = ipc.parseChildMessage(message, scope).type;
process.send({ type, execArgv: process.execArgv }, () => process.disconnect());
`,
);

describe('development source loader', () => {
  it('is the loader of the dev image too', () => {
    const dockerfile = readFileSync(
      join(gateway, '../../deploy/docker/zalo-gateway.Dockerfile'),
      'utf8',
    );
    const cmd = JSON.stringify(['node', ...LOADER]).slice(0, -1);
    expect(LOADER).toEqual([
      '--conditions=@spamkt/source',
      '--import',
      '@swc-node/register/esm-register',
    ]);
    expect(dockerfile.replace(/", "/g, '","')).toContain(`CMD ${cmd}`);
  });

  it(
    'resolves .js specifiers to TypeScript sources, in the process and in a forked child',
    async () => {
      const { stdout: out } = await promisify(execFile)(
        process.execPath,
        [...LOADER, parent, ipcUrl, child, JSON.stringify(SCOPE)],
        { cwd: gateway, encoding: 'utf8', timeout: CHILD_MS, env: { PATH: process.env.PATH } },
      );
      expect(JSON.parse(out.trim())).toEqual({
        parent: 'stop',
        child: { type: 'qr_cleared', execArgv: LOADER },
      });
    },
    CHILD_TEST_MS,
  );
});
