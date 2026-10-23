// Development-only server of the S0-10 dev QR page (dev/page.ts, static) and its JSON API: account
// status, the current login QR and test sends; refused unless NODE_ENV=development and ZALO_DEV_HTTP=true
// (product connect/re-scan stays owner-only, invariant 3). Sends go only through the supervisor to
// the child's per-account queue (invariant 6). A session needs the token written at start to
// <dataDir>/DEV_TOKEN_FILE (0600: Compose-network clients can forge any header); Host and Origin
// come from ZALO_DEV_HTTP_ORIGIN; then a cookie (HttpOnly, SameSite=Strict) plus a CSRF header.
// Dedup authority of the dev harness (production: the core's unique externalMessageId): a key (a
// UUIDv7 per click, the externalMessageId) keeps its outcome in <dataDir>/SENDS_FILE (0600) for
// its 24 h life, then is refused (KEY_EXPIRED): never sent twice; only a retryable never-sent
// failure lets it try again (a new attempt, a new IPC requestId). Logs carry codes only (inv. 7).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { type SendCommand, sendCommandSchema, threadTypeSchema } from '@spamkt/shared';
import { z } from 'zod';
import { type GatewayAccount, type GatewayConfig, parseJson, scopeId } from '../config.js';
import { GATEWAY_LOG, type GatewayLogger } from '../logger.js';
import type { Supervisor } from '../supervisor/supervisor.js';
import { PAGE_HEADERS, type PageAsset, PAGES } from './page.js';
import { type DevFs, fingerprint, fingerprintKey, readOptional, writeDurable } from './store.js';

export const MAX_BODY_BYTES = 32 * 1024; // 4000 code points of text, JSON-escaped, with room
export const MAX_URL_CHARS = 256;
export const MAX_SESSIONS = 64;
export const SESSION_TTL_MS = 12 * 60 * 60_000;
export const MAX_SENDS = 1_000; // keys of the last 24 h; full: refused, never evicted
export const SEND_KEY_TTL_MS = 24 * 60 * 60_000;
export const KEY_SKEW_MS = 5 * 60_000; // a key's time may be this far ahead of the server's
export const COOKIE = 'zalo_dev_sid';
export const DEV_TOKEN_FILE = 'dev-http-token';
export const SENDS_FILE = 'dev-http-sends.json';
export const SENDS_KEY_FILE = 'dev-http-sends.key'; // the fingerprints' HMAC key
export const MAX_ATTEMPTS = 10; // per key: retries of a retryable never-sent failure

export class DevServerError extends Error {
  override readonly name = 'DevServerError';
  constructor(readonly code: 'DEV_HTTP_DISABLED' | 'DEV_HTTP_STATE_INVALID' = 'DEV_HTTP_DISABLED') {
    super(`The development server cannot start: ${code}`);
  }
}
type Handler = (req: IncomingMessage, res: ServerResponse, path: string[]) => unknown;
class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

export interface DevServerDeps {
  config: Pick<GatewayConfig, 'nodeEnv' | 'devHttp' | 'accounts' | 'dataDir'>;
  supervisor: Pick<Supervisor, 'view' | 'send'>;
  log: GatewayLogger;
  now?: () => number; // monotonic: session expiry
  wallNow?: () => number; // epoch ms: idempotency key age
  listen?: { host: string; port: number }; // tests: 127.0.0.1:0; default config.devHttp
  fs?: DevFs; // tests: a failing write
}

/** The text limit is sendCommandSchema's (code points), checked on the built command. */
const sendBody = z.strictObject({
  idempotencyKey: z.uuid({ version: 'v7' }),
  threadType: threadTypeSchema,
  threadId: z.string().max(64),
  text: z.string(),
});
const outcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('sent') }),
  z.strictObject({ status: z.literal('unknown') }),
  z.strictObject({ status: z.literal('failed'), error: z.string(), retryable: z.boolean() }),
]);
type Outcome = z.infer<typeof outcomeSchema>;
/** f: content fingerprint; n: the last attempt; o: final outcome, null: may retry (never sent). */
const entrySchema = z.strictObject({
  f: z.string().regex(/^[0-9a-f]{64}$/),
  n: z
    .int()
    .min(0)
    .max(MAX_ATTEMPTS - 1),
  o: outcomeSchema.nullable(),
});
const sendsSchema = z.record(z.uuid({ version: 'v7' }), entrySchema);

const token = () => randomBytes(32).toString('hex');
const sha256 = (text: string) => createHash('sha256').update(text).digest();
const same = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b));
const keyTime = (key: string) => parseInt(key.replace(/-/g, '').slice(0, 12), 16); // UUIDv7 ms

export async function startDevServer(deps: DevServerDeps) {
  const { config, supervisor, log } = deps;
  const { nodeEnv, devHttp, dataDir } = config;
  if (nodeEnv !== 'development' || !devHttp || !dataDir) throw new DevServerError();
  const now = deps.now ?? (() => performance.now());
  const wall = deps.wallNow ?? Date.now;
  const accounts = new Map(config.accounts.map((a) => [a.channelAccountId, a]));
  const sessions = new Map<string, { csrf: string; at: number }>(); // oldest first
  const origins = new Set(devHttp.origins);
  const hosts = new Set(devHttp.origins.map((o) => new URL(o).host));

  // Sends of the last 24 h; an unreadable or invalid file or key refuses the start (no key lost).
  const [fs, sendsFile] = [deps.fs ?? fsp, join(dataDir, SENDS_FILE)];
  const invalid = () => Promise.reject(new DevServerError('DEV_HTTP_STATE_INVALID'));
  const stored = await readOptional(fs, sendsFile).catch(invalid);
  const parsedSends = sendsSchema.safeParse(parseJson(stored ?? '{}'));
  const hmacKey = await fingerprintKey(fs, join(dataDir, SENDS_KEY_FILE)).catch(invalid);
  if (!parsedSends.success || hmacKey === null) throw new DevServerError('DEV_HTTP_STATE_INVALID');
  const sends = new Map(Object.entries(parsedSends.data));
  const running = new Map<string, Promise<Outcome>>(); // keys whose attempt is in flight
  let writes = Promise.resolve();
  /** Durable replacement (store.ts); the next write waits for this one. */
  const save = () => {
    const text = JSON.stringify(Object.fromEntries(sends));
    const done = writes.then(() => writeDurable(fs, sendsFile, text));
    writes = done.catch(() => undefined);
    return done;
  };

  // A new token each start, the file replaced (never followed: `wx` after removal).
  const access = token();
  const tokenFile = join(dataDir, DEV_TOKEN_FILE);
  await fs.rm(tokenFile, { force: true });
  await fs.writeFile(tokenFile, `${access}\n`, { mode: 0o600, flag: 'wx' });

  const session = (req: IncomingMessage) => {
    const cookies = (req.headers.cookie ?? '').split(';').map((c) => c.trim().split('='));
    const sid = cookies.find(([name]) => name === COOKIE)?.[1];
    const found = sid === undefined ? undefined : sessions.get(sid);
    if (!found || now() - found.at >= SESSION_TTL_MS) throw new HttpError(401, 'SESSION_REQUIRED');
    const sent = req.headers['x-csrf-token'];
    if (typeof sent !== 'string' || !same(sent, found.csrf))
      throw new HttpError(403, 'CSRF_INVALID');
  };

  const account = (id: string) => {
    const parsed = scopeId.safeParse(id);
    const found = parsed.success ? accounts.get(parsed.data) : undefined;
    if (!found) throw new HttpError(404, 'ACCOUNT_NOT_FOUND');
    return found;
  };

  /** An oversized body is drained, not read (the socket stays usable for the 413). */
  const readJson = (req: IncomingMessage): Promise<unknown> => {
    const type = req.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
    if (type !== 'application/json') throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE');
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE');
    }
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size <= MAX_BODY_BYTES) chunks.push(chunk);
      });
      req.on('error', () => reject(new HttpError(400, 'INVALID_REQUEST')));
      req.on('end', () => {
        if (size > MAX_BODY_BYTES) return reject(new HttpError(413, 'PAYLOAD_TOO_LARGE'));
        const json = parseJson(Buffer.concat(chunks).toString('utf8'));
        if (json === undefined) reject(new HttpError(400, 'INVALID_JSON'));
        else resolve(json);
      });
    });
  };

  /** One attempt: stored as `unknown` before it starts (a restart mid-send never resends it). */
  const attempt = async (key: string, f: string, command: SendCommand): Promise<Outcome> => {
    const before = sends.get(key);
    const n = before ? before.n + 1 : 0;
    sends.set(key, { f, n, o: { status: 'unknown' } });
    await save().catch(() => {
      if (before)
        sends.set(key, before); // nothing sent: the key stays as it was
      else sends.delete(key);
      throw new HttpError(503, 'STATE_IO');
    });
    const result = await supervisor.send(command, n); // never rejects
    const o: Outcome =
      result.status === 'sent' || result.error === 'unknown'
        ? { status: result.status === 'sent' ? 'sent' : 'unknown' }
        : { status: 'failed', error: result.error, retryable: result.retryable };
    sends.set(key, { f, n, o: o.status === 'failed' && o.retryable ? null : o });
    await save().catch(() => log.warn(GATEWAY_LOG.devHttpRejected, { code: 'STATE_IO' }));
    return o;
  };

  /** The same key again: its attempt in flight or its final outcome; expired: refused. */
  const send = async ({ tenantId, channelAccountId }: GatewayAccount, req: IncomingMessage) => {
    const parsed = sendBody.safeParse(await readJson(req));
    if (!parsed.success) throw new HttpError(400, 'INVALID_REQUEST');
    const { idempotencyKey, threadType, threadId, text } = parsed.data;
    const command = sendCommandSchema.safeParse({
      ...{ tenantId, channelAccountId, externalMessageId: idempotencyKey.toLowerCase() },
      ...{ origin: 'staff', priority: 'manual', threadType, threadId },
      ...{ content: { type: 'text', text }, quoteMsgId: null },
    });
    if (!command.success) throw new HttpError(400, 'INVALID_REQUEST');
    const key = command.data.externalMessageId;
    const age = wall() - keyTime(key);
    if (!(age < SEND_KEY_TTL_MS && age >= -KEY_SKEW_MS)) throw new HttpError(409, 'KEY_EXPIRED');
    for (const k of sends.size >= MAX_SENDS ? sends.keys() : []) {
      if (wall() - keyTime(k) >= SEND_KEY_TTL_MS && !running.has(k)) sends.delete(k); // refused now
    }
    const f = fingerprint(hmacKey, [channelAccountId, threadType, threadId, text]);
    const known = sends.get(key);
    if (known && known.f !== f) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT');
    const inFlight = running.get(key);
    if (inFlight) return inFlight;
    if (known?.o) return known.o;
    if (known && known.n + 1 >= MAX_ATTEMPTS) throw new HttpError(409, 'ATTEMPTS_EXHAUSTED');
    if (!known && sends.size >= MAX_SENDS) throw new HttpError(429, 'TOO_MANY_SENDS');
    const outcome = attempt(key, f, command.data).finally(() => running.delete(key));
    running.set(key, outcome);
    return outcome;
  };

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<unknown> => {
    if ((req.url ?? '').length > MAX_URL_CHARS) throw new HttpError(414, 'URI_TOO_LONG');
    if (!hosts.has(req.headers.host ?? '')) throw new HttpError(403, 'HOST_REJECTED');
    const origin = req.headers.origin;
    if (req.method !== 'GET' && req.method !== 'POST') {
      throw new HttpError(405, 'METHOD_NOT_ALLOWED');
    }
    if ((req.method === 'POST' || origin !== undefined) && !origins.has(origin ?? '')) {
      throw new HttpError(403, 'ORIGIN_REJECTED');
    }
    const path = new URL(req.url ?? '/', 'http://localhost').pathname.split('/').slice(1);
    const found = routes.find(
      ([method, parts]) =>
        req.method === method &&
        path.length === parts.length &&
        parts.every((p, i) => p === '*' || p === path[i]),
    );
    if (!found) throw new HttpError(404, 'NOT_FOUND');
    const [, , needsSession, handler] = found;
    if (needsSession) session(req);
    return handler(req, res, path);
  };

  const openSession: Handler = (req, res) => {
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (bearer === undefined || !same(bearer, access)) throw new HttpError(401, 'TOKEN_INVALID');
    const [sid, csrf] = [token(), token()];
    for (const [sid, { at }] of sessions) if (now() - at >= SESSION_TTL_MS) sessions.delete(sid);
    if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
    sessions.set(sid, { csrf, at: now() });
    const maxAge = SESSION_TTL_MS / 1000;
    const cookie = `${COOKIE}=${sid}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=${maxAge}`;
    res.setHeader('set-cookie', cookie);
    return { csrfToken: csrf };
  };
  const list: Handler = () => ({
    accounts: [...accounts.values()].map(({ tenantId, channelAccountId }) => {
      const {
        state = 'idle',
        session: s = null,
        qr = null,
      } = supervisor.view(channelAccountId) ?? {};
      return {
        ...{ tenantId, channelAccountId, state, session: s?.state ?? null },
        ...{ reason: s?.reason ?? null, qrExpiresAt: qr?.expiresAt ?? null },
      };
    }),
  });
  const qr: Handler = (_req, _res, path) => {
    const qr = supervisor.view(account(path[2] ?? '').channelAccountId)?.qr;
    if (!qr) throw new HttpError(404, 'QR_NOT_AVAILABLE');
    return { image: qr.image, expiresAt: qr.expiresAt };
  };
  const page =
    (asset: PageAsset): Handler =>
    () =>
      asset;
  /** [method, path parts ('*': any one part), needs a session, handler]. */
  const routes: [string, string[], boolean, Handler][] = [
    ['GET', [''], false, page(PAGES.html)],
    ['GET', ['app.js'], false, page(PAGES.js)],
    ['GET', ['app.css'], false, page(PAGES.css)],
    ['POST', ['api', 'session'], false, openSession],
    ['GET', ['api', 'accounts'], true, list],
    ['GET', ['api', 'accounts', '*', 'qr'], true, qr],
    ['POST', ['api', 'accounts', '*', 'send'], true, (req, _res, p) => send(account(p[2]!), req)],
  ];
  const assets = new Set<unknown>(Object.values(PAGES));

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('x-content-type-options', 'nosniff');
    for (const [name, value] of Object.entries(PAGE_HEADERS)) res.setHeader(name, value);
    void route(req, res)
      .then(
        (body) => {
          if (!assets.has(body)) return [200, body] as const;
          const { type, body: text } = body as PageAsset;
          res.writeHead(200, { 'content-type': type }).end(text);
          return [200, null] as const; // written
        },
        (err: unknown) => {
          const { status, code } = err instanceof HttpError ? err : new HttpError(500, 'INTERNAL');
          const routine = status === 401 || status === 403 || status === 404; // polls, probes
          log[routine ? 'debug' : 'warn'](GATEWAY_LOG.devHttpRejected, { code });
          res.setHeader('connection', 'close'); // its body may be unread: never drained on keep-alive
          return [status, { code }] as const;
        },
      )
      .then(([status, body]) => {
        if (!res.headersSent) res.writeHead(status).end(JSON.stringify(body));
      })
      .catch(() => res.destroy());
  };

  const server = createServer(
    { maxHeaderSize: 8 * 1024, requestTimeout: 15_000, headersTimeout: 10_000 },
    handle,
  );
  server.maxConnections = 32;
  const { host, port } = deps.listen ?? devHttp;
  const dropToken = () => fs.rm(tokenFile, { force: true }).catch(() => undefined);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  }).catch(async (err: unknown) => {
    await dropToken(); // no server: no token left looking valid
    throw err;
  });
  // A later server error is logged, never thrown: it must not end the gateway and its children.
  server.on('error', () => log.error(GATEWAY_LOG.devHttpRejected, { code: 'SERVER_ERROR' }));
  log.info(GATEWAY_LOG.devHttpStarted, { count: accounts.size }); // never the token
  return {
    port: (server.address() as AddressInfo).port,
    http: server, // tests: its error events
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }).then(dropToken),
  };
}
