// Architecture checks of the realtime layer (S2-15a; brainstorm D1, D10; lessons 16, 17, 20), read
// from the source files on disk (no lint, no database): socket.io and @socket.io/* are imported
// only under apps/api/src/modules/realtime/ among apps/*/src and packages/*/src; no Nest websocket
// gateway anywhere; in the realtime module no Server#close, `.emit(` only in realtime.server.ts
// (S2-15b: one io.local.to(<session rooms>) emit), never a cluster-wide emit (io.to, io.emit,
// io.in, .broadcast: the adapter would repeat it on every instance), no handshake query or
// headers, and socket listeners only for 'disconnect' / 'error', plus (S3-15b, on purpose) the one
// client event `push.presence` (REALTIME_CLIENT_EVENTS.pushPresence) in realtime.server.ts only: a
// hint that can only lower the caller's own pushes, never grant anything. Each check fires on a
// sample.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const REALTIME_DIR = 'apps/api/src/modules/realtime/';
const SERVER_FILE = `${REALTIME_DIR}realtime.server.ts`;
// Spelled in two parts so this file never matches the repository's own greps.
const NEST_WS = ['@nestjs/' + 'websockets', 'WebSocket' + 'Gateway'];

const SOCKET_IO_IMPORT =
  /\b(?:from|import|require)\s*\(?\s*['"](?:socket\.io|@socket\.io\/[^'"]+)['"]/;
const RULES: readonly (readonly [string, RegExp])[] = [
  ['server close', /\bio\.close\(|\.io\.close\(/],
  ['cluster emit', /\bio[?!]?\.(?:to|emit|in)\(|\.broadcast\b/],
  ['handshake query or headers', /handshake\.(query|headers)\b|handshake\[['"](query|headers)/],
];
const LISTENER = /\bsocket\s*\.\s*(?:on|once|addListener|prependListener)\s*\(\s*([^,)]*)/g;
const LIFECYCLE = /^['"`](disconnect|error)['"`]$/;
const PRESENCE = /^(?:['"`]push\.presence['"`]|REALTIME_CLIENT_EVENTS\.pushPresence)$/;

/** The violations of `text` when it is the file `path` (repository-relative, `/` separators). */
export function violations(path: string, text: string): string[] {
  const found: string[] = [];
  const realtime = path.startsWith(REALTIME_DIR);
  if (SOCKET_IO_IMPORT.test(text) && !realtime) found.push('socket.io import');
  for (const name of NEST_WS) if (text.includes(name)) found.push('nest websocket gateway');
  if (!realtime) return found;
  for (const [rule, pattern] of RULES) if (pattern.test(text)) found.push(rule);
  if (path !== SERVER_FILE && /\.emit\(/.test(text)) found.push('emit');
  for (const [, event] of text.matchAll(LISTENER)) {
    const name = event!.trim();
    if (LIFECYCLE.test(name) || (path === SERVER_FILE && PRESENCE.test(name))) continue;
    found.push('client event handler');
  }
  return found;
}

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'dist') out.push(...sources(path));
    } else if (/\.(?:[cm]?[jt]sx?)$/.test(entry.name) && !/\.test\.[jt]sx?$/.test(entry.name)) {
      out.push(path);
    }
  }
  return out;
}

const roots = ['apps', 'packages'].flatMap((top) =>
  readdirSync(join(ROOT, top), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => `${top}/${d.name}/src`)
    .filter((dir) => existsSync(join(ROOT, dir))),
);

describe('realtime boundary', () => {
  it('holds for every source file of apps/*/src and packages/*/src', () => {
    const files = roots.flatMap(sources);
    expect(files).toContain(SERVER_FILE);
    const broken = files.flatMap((path) =>
      violations(path, readFileSync(join(ROOT, path), 'utf8')).map((v) => `${path}: ${v}`),
    );
    expect(broken).toEqual([]);
  });

  it('the realtime module really imports socket.io (the check is not vacuous)', () => {
    const text = readFileSync(join(ROOT, SERVER_FILE), 'utf8');
    expect(SOCKET_IO_IMPORT.test(text)).toBe(true);
    expect(text).toContain('local.to('); // the one emit goes to this instance's sockets only
    expect(relative(ROOT, join(ROOT, REALTIME_DIR))).toBe('apps/api/src/modules/realtime');
  });

  it('fires on violating samples', () => {
    const chat = 'apps/api/src/modules/chat/x.ts';
    const rt = `${REALTIME_DIR}x.ts`;
    const cases: [string, string, string][] = [
      [chat, "import { Server } from 'socket.io';", 'socket.io import'],
      [chat, "import { createAdapter } from '@socket.io/redis-adapter';", 'socket.io import'],
      [chat, "const m = await import('socket.io');", 'socket.io import'],
      [chat, `import { Gateway } from '${NEST_WS[0]}';`, 'nest websocket gateway'],
      [rt, `@${NEST_WS[1]}()`, 'nest websocket gateway'],
      [rt, 'await this.io.close();', 'server close'],
      [rt, 'io.close();', 'server close'],
      [rt, "io.local.to(room).emit('message.received', {});", 'emit'],
      [rt, "socket.emit('message.received', {});", 'emit'],
      [SERVER_FILE, "this.io.to(room).emit('x', {});", 'cluster emit'],
      [SERVER_FILE, "io.emit('x', {});", 'cluster emit'],
      [SERVER_FILE, "io?.in(room).emit('x', {});", 'cluster emit'],
      [SERVER_FILE, "io!.to(rooms).emit('x', {});", 'cluster emit'],
      [SERVER_FILE, "socket.broadcast.to(room).emit('x', {});", 'cluster emit'],
      [rt, 'const t = socket.handshake.query.token;', 'handshake query or headers'],
      [rt, 'const a = socket.handshake.headers.authorization;', 'handshake query or headers'],
      [rt, "socket.on('message.send', handler);", 'client event handler'],
      [rt, 'socket.on(name, handler);', 'client event handler'],
      [rt, "socket.once('anything', handler);", 'client event handler'],
      [SERVER_FILE, "socket.on('push.other', handler);", 'client event handler'],
      [SERVER_FILE, 'socket.on(REALTIME_CLIENT_EVENTS.other, handler);', 'client event handler'],
      [rt, "socket.on('push.presence', handler);", 'client event handler'],
      [rt, 'socket.on(REALTIME_CLIENT_EVENTS.pushPresence, handler);', 'client event handler'],
    ];
    for (const [path, text, rule] of cases) {
      expect([text, violations(path, text)]).toEqual([text, [rule]]);
    }
    expect(violations(rt, "import { Server } from 'socket.io';")).toEqual([]);
    expect(violations(SERVER_FILE, 'this.#io.local.to(rooms).emit(event, payload);')).toEqual([]);
    expect(violations(rt, 'socket.broadcast.emit(x);')).toEqual(['cluster emit', 'emit']);
    expect(violations(rt, "socket.on('disconnect', () => undefined);")).toEqual([]);
    expect(violations(rt, "socket.on('error', () => undefined);")).toEqual([]);
    expect(violations(SERVER_FILE, "socket.on('push.presence', (p) => p);")).toEqual([]);
    const presence = 'socket.on(REALTIME_CLIENT_EVENTS.pushPresence, (p) => p);';
    expect(violations(SERVER_FILE, presence)).toEqual([]);
  });

  it('realtime.server.ts listens to exactly disconnect and push.presence (S3-15b)', () => {
    const text = readFileSync(join(ROOT, SERVER_FILE), 'utf8');
    const names = [...text.matchAll(LISTENER)].map(([, event]) => event!.trim()).sort();
    expect(names).toEqual(["'disconnect'", 'REALTIME_CLIENT_EVENTS.pushPresence']);
  });
});
