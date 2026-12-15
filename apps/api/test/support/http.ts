// Raw HTTP client of the API suites that run a real server on a loopback port: node:http (fetch
// forbids setting Host, and joins repeated headers), so a test chooses Host, Origin, Sec-Fetch-Site,
// Content-Type and repeated header lines freely. Never leaves 127.0.0.1.
import { type IncomingHttpHeaders, request as httpRequest } from 'node:http';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
}

export interface SendOptions {
  /** The body; GET/HEAD and null send none. A body-less POST/PUT/PATCH/DELETE declares
   * `Content-Length: 0` (unless `headers` names content-length), in both header modes: never
   * Transfer-Encoding, which Node would otherwise add when the headers are raw lines. */
  readonly body?: string | Buffer | null;
  /** Same-origin JSON headers (Origin http://<host>, Sec-Fetch-Site same-origin, Content-Type
   * application/json). Default: on for unsafe methods, off for GET/HEAD/OPTIONS (opt in). */
  readonly sameOrigin?: boolean;
  /** Override the headers; `undefined` removes one. */
  readonly headers?: Readonly<Record<string, string | undefined>>;
  /** Extra header lines sent as given after the others (a repeated name stays repeated). */
  readonly lines?: readonly (readonly [string, string])[];
}

/** One request to 127.0.0.1:`port` with Host `host` (a name, or name:port); an unsafe method is a
 * same-origin JSON request of that origin unless `sameOrigin` is false. */
export function send(
  port: number,
  method: string,
  host: string,
  path: string,
  { body, headers = {}, lines = [], sameOrigin = !SAFE.has(method) }: SendOptions = {},
): Promise<Reply> {
  const named: Record<string, string> = { host };
  if (sameOrigin) {
    named['content-type'] = 'application/json';
    named.origin = `http://${host}`;
    named['sec-fetch-site'] = 'same-origin';
  }
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) delete named[name];
    else named[name] = value;
  }
  const payload = method === 'GET' || method === 'HEAD' || body == null ? undefined : body;
  // Node sends no length for a DELETE body by default: declare it.
  if (payload !== undefined) named['content-length'] = String(Buffer.byteLength(payload));
  else if (!SAFE.has(method) && !('content-length' in headers)) named['content-length'] = '0';
  // Raw lines (repeated names) only when asked; the object form otherwise.
  const all = lines.length === 0 ? named : [...Object.entries(named), ...lines].flat();
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: all }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}
