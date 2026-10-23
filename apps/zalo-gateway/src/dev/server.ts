// Development-only JSON server (S0-10 dev QR page; the page itself is S0-10i2): account status, the
// current login QR and test sends. Product connect/re-scan is owner-only (invariant 3); this is a
// local harness, refused unless NODE_ENV=development and ZALO_DEV_HTTP=true (config.ts). Sends go
// only through the supervisor to the child's per-account queue (invariant 6). Protections: a
// session needs the access token written at start to <dataDir>/DEV_TOKEN_FILE (0600; any process
// on the Compose network can reach the port, headers alone prove nothing); Host and Origin from
// ZALO_DEV_HTTP_ORIGIN (DNS rebinding, cross-site; Origin required on every POST, refused if foreign
// on a GET); a session cookie (HttpOnly, SameSite=Strict) plus a CSRF header on every other call;
// bounded inputs; `Cache-Control: no-store`; stable error codes. A send's idempotency key is its
// externalMessageId and IPC requestId: a repeated click gets the first outcome (24 h here, then the
// child's AnsweredRequests), never a second send; an ambiguous one is `unknown`, never resent. In
// production the core's unique externalMessageId is the dedup. Never logs or echoes message text,
// the QR, the token or credentials (invariant 7): logs carry codes only.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { type SendCommand, sendCommandSchema, threadTypeSchema } from '@spamkt/shared';
import { z } from 'zod';
import type { GatewayAccount, GatewayConfig } from '../config.js';
import { scopeId } from '../config.js';
import { GATEWAY_LOG, type GatewayLogger } from '../logger.js';
import { AnsweredRequests } from '../session/ipc.js';
import type { Supervisor } from '../supervisor/supervisor.js';

export const MAX_BODY_BYTES = 32 * 1024; // 4000 code points of text, JSON-escaped, with room
export const MAX_URL_CHARS = 256;
export const MAX_SESSIONS = 16;
export const SESSION_TTL_MS = 12 * 60 * 60_000;
export const MAX_SENDS = 1_000; // idempotency keys kept (in flight or answered), oldest evicted
export const SEND_KEY_TTL_MS = 24 * 60 * 60_000;
export const COOKIE = 'zalo_dev_sid';
export const DEV_TOKEN_FILE = 'dev-http-token';

export class DevServerError extends Error {
  override readonly name = 'DevServerError';
  readonly code = 'DEV_HTTP_DISABLED';
  constructor() {
    super('The development server needs NODE_ENV=development and ZALO_DEV_HTTP=true');
  }
}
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
  now?: () => number; // monotonic: session and idempotency expiry
  listen?: { host: string; port: number }; // tests: 127.0.0.1:0; default config.devHttp
}
export interface DevServer {
  readonly port: number;
  close(): Promise<void>;
}

/** Without the code points check of sendCommandSchema, which runs on the built command. */
const sendBody = z.strictObject({
  idempotencyKey: z.uuid(),
  threadType: threadTypeSchema,
  threadId: z.string().max(64),
  text: z.string().max(MAX_BODY_BYTES),
});
type Outcome =
  | { status: 'sent' }
  | { status: 'unknown' }
  | { status: 'failed'; error: string; retryable: boolean };
type Entry = { fingerprint: string; outcome: Promise<Outcome> };

const token = () => randomBytes(32).toString('hex'); // lowercase: AnsweredRequests keys
const sha256 = (text: string) => createHash('sha256').update(text).digest();
const same = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b));

export async function startDevServer(deps: DevServerDeps): Promise<DevServer> {
  const { config, supervisor, log } = deps;
  const { nodeEnv, devHttp, dataDir } = config;
  if (nodeEnv !== 'development' || devHttp === null || dataDir === null) {
    throw new DevServerError();
  }
  const now = deps.now ?? (() => performance.now());
  const accounts = new Map(config.accounts.map((a) => [a.channelAccountId, a]));
  const sessions = new AnsweredRequests<string>(now, SESSION_TTL_MS, MAX_SESSIONS); // sid → csrf
  const sends = new AnsweredRequests<Entry>(now, SEND_KEY_TTL_MS, MAX_SENDS);
  const origins = new Set(devHttp.origins);
  const hosts = new Set(devHttp.origins.map((o) => new URL(o).host));

  // A new token each start, the file replaced (never followed: `wx` after removal).
  const access = token();
  const tokenFile = join(dataDir, DEV_TOKEN_FILE);
  await rm(tokenFile, { force: true });
  await writeFile(tokenFile, `${access}\n`, { mode: 0o600, flag: 'wx' });

  const session = (req: IncomingMessage) => {
    const cookies = (req.headers.cookie ?? '').split(';').map((c) => c.trim().split('='));
    const sid = cookies.find(([name]) => name === COOKIE)?.[1];
    const csrf = sid && /^[0-9a-f]{64}$/.test(sid) ? sessions.get(sid) : undefined;
    if (csrf === undefined) throw new HttpError(401, 'SESSION_REQUIRED');
    const sent = req.headers['x-csrf-token'];
    if (typeof sent !== 'string' || !same(sent, csrf)) throw new HttpError(403, 'CSRF_INVALID');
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
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new HttpError(400, 'INVALID_JSON')); // the parser's message quotes the input
        }
      });
    });
  };

  const outcomeOf = async (command: SendCommand): Promise<Outcome> => {
    const result = await supervisor.send(command); // never rejects
    if (result.status === 'sent') return { status: 'sent' };
    if (result.error === 'unknown') return { status: 'unknown' };
    return { status: 'failed', error: result.error, retryable: result.retryable };
  };

  /**
   * The same key again: the first submission's outcome (in flight or answered), never a resend;
   * a retryable never-sent failure (not_connected, temporary) is forgotten, so the key may retry.
   */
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
    const hash = sha256(JSON.stringify([channelAccountId, threadType, threadId, text]));
    const fingerprint = hash.toString('hex');
    const key = command.data.externalMessageId;
    const known = sends.get(key);
    if (known && known.fingerprint !== fingerprint) {
      throw new HttpError(409, 'IDEMPOTENCY_CONFLICT'); // another message under the same key
    }
    if (known) return known.outcome;
    const entry = { fingerprint, outcome: outcomeOf(command.data) };
    sends.set(key, entry);
    const outcome = await entry.outcome;
    if (outcome.status === 'failed' && outcome.retryable && sends.get(key) === entry) {
      sends.delete(key);
    }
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
    const at = (method: string, ...parts: string[]) =>
      req.method === method &&
      path.length === parts.length &&
      parts.every((p, i) => p === '*' || p === path[i]);

    if (at('POST', 'api', 'session')) {
      const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
      if (bearer === undefined || !same(bearer, access)) throw new HttpError(401, 'TOKEN_INVALID');
      const [sid, csrf] = [token(), token()];
      sessions.set(sid, csrf);
      const maxAge = SESSION_TTL_MS / 1000;
      const cookie = `${COOKIE}=${sid}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=${maxAge}`;
      res.setHeader('set-cookie', cookie);
      return { csrfToken: csrf };
    }
    if (!at('GET', 'api', 'accounts') && !at('GET', 'api', 'accounts', '*', 'qr')) {
      if (!at('POST', 'api', 'accounts', '*', 'send')) throw new HttpError(404, 'NOT_FOUND');
    }
    session(req);
    if (path.length === 2) {
      const list = [...accounts.values()].map(({ tenantId, channelAccountId }) => {
        const view = supervisor.view(channelAccountId);
        const { state = 'idle', session: s = null, qr = null } = view ?? {};
        return {
          ...{ tenantId, channelAccountId, state, session: s?.state ?? null },
          ...{ reason: s?.reason ?? null, qrExpiresAt: qr?.expiresAt ?? null },
        };
      });
      return { accounts: list };
    }
    const found = account(path[2] ?? '');
    if (req.method === 'POST') return send(found, req);
    const qr = supervisor.view(found.channelAccountId)?.qr;
    if (!qr) throw new HttpError(404, 'QR_NOT_AVAILABLE');
    return { image: qr.image, expiresAt: qr.expiresAt };
  };

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-frame-options', 'DENY');
    void route(req, res)
      .then(
        (body) => [200, body] as const,
        (err: unknown) => {
          const { status, code } = err instanceof HttpError ? err : new HttpError(500, 'INTERNAL');
          log[status === 404 ? 'debug' : 'warn'](GATEWAY_LOG.devHttpRejected, { code }); // polls
          if (status === 413) res.setHeader('connection', 'close');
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
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  log.info(GATEWAY_LOG.devHttpStarted, { count: accounts.size }); // never the token
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
