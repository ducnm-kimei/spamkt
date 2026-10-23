// Development-only JSON server (S0-10 dev QR page; the page itself is S0-10i2): account status, the
// current login QR and test sends. Product connect/re-scan is owner-only (invariant 3); this is a
// local harness, refused unless NODE_ENV=development and ZALO_DEV_HTTP=true (config.ts). Sends go
// only through the supervisor to the child's per-account queue (invariant 6). Protections: Host
// allowlist (DNS rebinding), Origin required on every POST (refused if foreign on a GET), a local
// session cookie (HttpOnly, SameSite=Strict) plus a CSRF header on every call past POST
// /api/session, bounded inputs, `Cache-Control: no-store`, an idempotency key per send (a repeated
// click never sends twice; an ambiguous result is `unknown`, never resent), stable error codes.
// Never logs or echoes message text, the QR or credentials (invariant 7): logs carry codes only.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type SendCommand, sendCommandSchema, threadTypeSchema } from '@spamkt/shared';
import { z } from 'zod';
import { type GatewayConfig, scopeId } from '../config.js';
import { GATEWAY_LOG, type GatewayLogger } from '../logger.js';
import type { Supervisor } from '../supervisor/supervisor.js';

export const MAX_BODY_BYTES = 32 * 1024; // 4000 code points of text, JSON-escaped, with room
export const MAX_URL_CHARS = 256;
export const MAX_SESSIONS = 16;
export const SESSION_TTL_MS = 12 * 60 * 60_000;
export const MAX_SENDS = 256; // idempotency entries kept (in flight or answered)
export const SEND_KEY_TTL_MS = 30 * 60_000;
export const COOKIE = 'zalo_dev_sid';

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
  config: Pick<GatewayConfig, 'nodeEnv' | 'devHttp' | 'accounts'>;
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
type Entry = { at: number; fingerprint: string; outcome: Promise<Outcome> };

const token = () => randomBytes(32).toString('base64url');
const sha256 = (text: string) => createHash('sha256').update(text).digest();
const same = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b));

export async function startDevServer(deps: DevServerDeps): Promise<DevServer> {
  const { config, supervisor, log } = deps;
  if (config.nodeEnv !== 'development' || config.devHttp === null) throw new DevServerError();
  const now = deps.now ?? (() => performance.now());
  const accounts = new Map(config.accounts.map((a) => [a.channelAccountId, a]));
  const sessions = new Map<string, { csrf: string; at: number }>();
  const sends = new Map<string, Entry>();
  let hosts = new Set<string>();
  let origins = new Set<string>();

  /** Oldest first: entries past their TTL go; then the oldest beyond `max`. */
  const prune = <T extends { at: number }>(map: Map<string, T>, ttl: number, max: number) => {
    for (const [key, { at }] of map) {
      if (now() - at < ttl && map.size <= max) break;
      map.delete(key);
    }
  };

  const session = (req: IncomingMessage) => {
    prune(sessions, SESSION_TTL_MS, MAX_SESSIONS);
    const cookies = (req.headers.cookie ?? '').split(';').map((c) => c.trim().split('='));
    const sid = cookies.find(([name]) => name === COOKIE)?.[1];
    const found = sid === undefined ? undefined : sessions.get(sid);
    if (!found) throw new HttpError(401, 'SESSION_REQUIRED');
    const csrf = req.headers['x-csrf-token'];
    if (typeof csrf !== 'string' || !same(csrf, found.csrf))
      throw new HttpError(403, 'CSRF_INVALID');
  };

  const account = (id: string) => {
    const parsed = scopeId.safeParse(id);
    const found = parsed.success ? accounts.get(parsed.data) : undefined;
    if (!found) throw new HttpError(404, 'ACCOUNT_NOT_FOUND');
    return found;
  };

  const readJson = async (req: IncomingMessage): Promise<unknown> => {
    const type = req.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
    if (type !== 'application/json') throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE');
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new HttpError(413, 'PAYLOAD_TOO_LARGE');
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } catch {
      throw new HttpError(400, 'INVALID_JSON'); // the parser's message quotes the input: dropped
    }
  };

  const outcomeOf = async (command: SendCommand): Promise<Outcome> => {
    const result = await supervisor.send(command).catch(() => null);
    if (result?.status === 'sent') return { status: 'sent' };
    if (!result || result.error === 'unknown') return { status: 'unknown' };
    return { status: 'failed', error: result.error, retryable: result.retryable };
  };

  /** The same key again: the first submission's outcome (in flight or answered), never a resend. */
  const send = async (id: string, req: IncomingMessage) => {
    const parsed = sendBody.safeParse(await readJson(req));
    if (!parsed.success) throw new HttpError(400, 'INVALID_REQUEST');
    const { idempotencyKey, threadType, threadId, text } = parsed.data;
    const { tenantId, channelAccountId } = account(id);
    const command = sendCommandSchema.safeParse({
      ...{ tenantId, channelAccountId, externalMessageId: idempotencyKey.toLowerCase() },
      ...{ origin: 'staff', priority: 'manual', threadType, threadId },
      ...{ content: { type: 'text', text }, quoteMsgId: null },
    });
    if (!command.success) throw new HttpError(400, 'INVALID_REQUEST');
    const fingerprint = sha256(
      JSON.stringify([channelAccountId, threadType, threadId, text]),
    ).toString('hex');
    const key = command.data.externalMessageId;
    prune(sends, SEND_KEY_TTL_MS, Infinity);
    const known = sends.get(key);
    if (known && known.fingerprint !== fingerprint) {
      throw new HttpError(409, 'IDEMPOTENCY_CONFLICT'); // another message under the same key
    }
    if (known) return known.outcome;
    if (sends.size >= MAX_SENDS) throw new HttpError(429, 'TOO_MANY_SENDS');
    const outcome = outcomeOf(command.data);
    sends.set(key, { at: now(), fingerprint, outcome });
    return outcome;
  };

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<unknown> => {
    if ((req.url ?? '').length > MAX_URL_CHARS) throw new HttpError(414, 'URI_TOO_LONG');
    if (!hosts.has(req.headers.host ?? '')) throw new HttpError(403, 'HOST_REJECTED');
    const origin = req.headers.origin;
    if (req.method !== 'GET' && req.method !== 'POST')
      throw new HttpError(405, 'METHOD_NOT_ALLOWED');
    if ((req.method === 'POST' || origin !== undefined) && !origins.has(origin ?? '')) {
      throw new HttpError(403, 'ORIGIN_REJECTED');
    }
    const path = new URL(req.url ?? '/', 'http://localhost').pathname.split('/').slice(1);
    const at = (method: string, ...parts: string[]) =>
      req.method === method &&
      path.length === parts.length &&
      parts.every((p, i) => p === '*' || p === path[i]);

    if (at('POST', 'api', 'session')) {
      prune(sessions, SESSION_TTL_MS, MAX_SESSIONS - 1);
      const [sid, csrf] = [token(), token()];
      sessions.set(sid, { csrf, at: now() });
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
    const { channelAccountId } = account(path[2] ?? '');
    if (req.method === 'POST') return send(channelAccountId, req);
    const qr = supervisor.view(channelAccountId)?.qr;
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
          if (status === 413) res.setHeader('connection', 'close'); // the rest is never read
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
  const { host, port } = deps.listen ?? config.devHttp;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  // The port as the browser sees it: Compose publishes the same number on 127.0.0.1 (j1).
  const bound = (server.address() as AddressInfo).port;
  hosts = new Set([`localhost:${bound}`, `127.0.0.1:${bound}`]);
  origins = new Set([...hosts].map((h) => `http://${h}`));
  log.info(GATEWAY_LOG.devHttpStarted, { count: accounts.size });
  return {
    port: bound,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
