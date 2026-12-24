// Bounded media downloads over an injected fetcher: no network, no real Zalo (invariant 10).
import { DEFAULT_MEDIA_MAX_BYTES, type AccountScope } from '@spamkt/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  allowedMediaUrl,
  DEFAULT_MEDIA_TIMEOUT_MS,
  downloadMedia,
  looksLikeHtml,
  MediaError,
  safeContentType,
  type MediaDeps,
  type MediaFetch,
  type MediaResponse,
} from './media.js';

const TENANT = '0199a000-0000-7000-8000-000000000001';
const ACCOUNT = '0199a000-0000-7000-8000-0000000000a1';
const OTHER = '0199a000-0000-7000-8000-0000000000a2';
const OTHER_TENANT = '0199a000-0000-7000-8000-000000000002';
const HREF = 'https://f21-zpc.zdn.vn/jpg/123/secret-token.jpg?sig=abc';
const account: AccountScope = {
  tenantId: TENANT,
  channelAccountId: ACCOUNT,
  kind: 'zalo_personal',
};
const ref = (href = HREF, scope: Partial<AccountScope> = {}) => ({
  tenantId: TENANT,
  channelAccountId: ACCOUNT,
  externalEventId: '9001',
  href,
  ...scope,
});

function timers() {
  const due: { fn: () => void; ms: number }[] = [];
  const scheduler = {
    setTimeout: vi.fn((fn: () => void, ms: number) => {
      const d = { fn, ms };
      due.push(d);
      return d;
    }),
    clearTimeout: vi.fn((d: unknown) => void due.splice(due.indexOf(d as never), 1)),
  };
  const fire = () => due.splice(0).forEach((d) => d.fn());
  return { scheduler, due, fire };
}

// A string body would default to text/plain (an error page): media answers default to image/jpeg.
type Init = { status?: number; headers?: Record<string, string> };
const respond = (body: ConstructorParameters<typeof Response>[0], init: Init = {}) => {
  const headers = { 'content-type': 'image/jpeg', ...init.headers };
  return new Response(body, { status: 200, ...init, headers }) as unknown as MediaResponse;
};

function setup(fetch: MediaFetch, extra: Partial<MediaDeps> = {}) {
  const t = timers();
  const spy = vi.fn(fetch);
  const deps: MediaDeps = { account, fetch: spy, scheduler: t.scheduler, ...extra };
  return { ...t, fetch: spy, deps };
}

const stream = (chunks: Uint8Array[], stall = false) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(chunk);
      if (!stall) c.close();
    },
  });

/** Rejects with a MediaError whose code and message carry nothing but the code. */
async function expectCode(p: Promise<unknown>, code: string) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(MediaError);
  expect((err as MediaError).code).toBe(code);
  expect(String((err as Error).message)).toBe(code);
  expect(JSON.stringify(err)).not.toMatch(/zdn|secret|token|sig=/);
}

describe('media host allowlist', () => {
  it.each([
    'https://f21-zpc.zdn.vn/jpg/1/a.jpg',
    'https://zdn.vn/a',
    'https://Video.DLMD.me/v.mp4?x=1',
    'https://a.b.dlmd.me/file.pdf#frag',
  ])('allows %s', (href) => {
    expect(allowedMediaUrl(href)).not.toBeNull();
    expect(allowedMediaUrl(href)).not.toContain('#');
  });

  it.each([
    'https://f21-zpc.zdn.vn:8443/a.jpg', // non-default port
    'https://evilzdn.vn/a.jpg', // suffix without a dot boundary
    'https://zdn.vn.evil.test/a.jpg',
    'https://cdn.example.test/m',
    'https://localhost/a',
    'https://127.0.0.1/a',
    'https://2130706433/a', // decimal IPv4
    'https://[::1]/a',
    'https://10.0.0.5/a',
    'not a url',
  ])('refuses %s', (href) => {
    expect(allowedMediaUrl(href)).toBeNull();
  });

  it('never calls the fetcher for a refused host, IP or credentials', async () => {
    // https, credentials, IP literals and localhost: mediaRefSchema; host and port: the allowlist.
    for (const [href, code] of [
      ['https://cdn.example.test/m', 'host_not_allowed'],
      ['https://f21-zpc.zdn.vn:444/m', 'host_not_allowed'],
      ['http://f21-zpc.zdn.vn/m', 'invalid_ref'],
      ['https://169.254.169.254/latest', 'invalid_ref'],
      ['https://[::1]/m', 'invalid_ref'],
      ['https://localhost/m', 'invalid_ref'],
      ['https://u:p@f21-zpc.zdn.vn/m', 'invalid_ref'],
    ]) {
      const s = setup(async () => respond('x'));
      await expectCode(downloadMedia(ref(href), undefined, s.deps), code!);
      expect(s.fetch).not.toHaveBeenCalled();
    }
  });
});

describe('media scope', () => {
  it('refuses another account or tenant reference before fetching', async () => {
    for (const scope of [{ channelAccountId: OTHER }, { tenantId: OTHER_TENANT }]) {
      const s = setup(async () => respond('x'));
      await expectCode(downloadMedia(ref(HREF, scope), undefined, s.deps), 'scope_mismatch');
      expect(s.fetch).not.toHaveBeenCalled();
    }
  });

  it('refuses before start and malformed references or options', async () => {
    const s = setup(async () => respond('x'), { account: null });
    await expectCode(downloadMedia(ref(), undefined, s.deps), 'not_started');
    const t = setup(async () => respond('x'));
    await expectCode(downloadMedia({ ...ref(), extra: 1 }, undefined, t.deps), 'invalid_ref');
    for (const bad of [{ maxBytes: 0 }, { maxBytes: 1.5 }, { maxBytes: 1, extra: 1 }]) {
      await expectCode(downloadMedia(ref(), bad as never, t.deps), 'invalid_options');
    }
    expect(s.fetch).not.toHaveBeenCalled();
    expect(t.fetch).not.toHaveBeenCalled();
  });
});

describe('media download', () => {
  it('fetches the allowlisted URL without redirects or credentials and returns the bytes', async () => {
    const s = setup(async () =>
      respond(stream([new Uint8Array([1, 2]), new Uint8Array([3])]), {
        headers: { 'content-type': 'image/JPEG; charset=x', 'content-length': '3' },
      }),
    );
    const got = await downloadMedia(ref(), undefined, s.deps);
    expect(got).toEqual({ contentType: 'image/jpeg', bytes: new Uint8Array([1, 2, 3]) });
    expect(s.fetch).toHaveBeenCalledWith(
      HREF,
      expect.objectContaining({
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
      }),
    );
    expect(s.scheduler.setTimeout).toHaveBeenCalledWith(
      expect.any(Function),
      DEFAULT_MEDIA_TIMEOUT_MS,
    );
    expect(s.due).toEqual([]); // the timer is cleared
  });

  it.each([
    ['text/html', 'application/octet-stream'],
    ['image/svg+xml', 'application/octet-stream'],
    [null, 'application/octet-stream'],
    ['audio/aac', 'audio/aac'],
    ['video/mp4', 'video/mp4'],
    ['application/pdf', 'application/pdf'],
  ])('content type %s is stored as %s', (header, expected) => {
    expect(safeContentType(header)).toBe(expected);
  });

  // Observed live 23/12/2026: the Zalo CDN answers 301 to a mirror domain, same path.
  it.each([
    ['https://photo-stal-1.zdn.vn/a/b?x=1', 'https://photo-stal-1.zadn.vn/a/b?x=1', 301],
    ['https://video-stal-1.dlmd.me/a/b', 'https://video-stal-1.mdchat.me/a/b', 302],
    ['https://file-stal-1.dlfl.vn/a/b', 'https://file-stal-1.flchat.vn/a/b', 307],
  ])('follows the CDN mirror redirect of %s', async (from, to, status) => {
    const s = setup(async (url) =>
      url === from ? respond(null, { status, headers: { location: to } }) : respond('x'),
    );
    const got = await downloadMedia(ref(from), undefined, s.deps);
    expect(got.bytes).toEqual(new TextEncoder().encode('x'));
    expect(s.fetch.mock.calls.map(([url]) => url)).toEqual([from, to]);
    expect(s.fetch).toHaveBeenLastCalledWith(to, expect.objectContaining({ redirect: 'manual' }));
  });

  it.each([
    'https://127.0.0.1/',
    'https://evil.test/a',
    'https://mdchat.me.evil.test/a',
    'http://a.zdn.vn/a',
    'https://u:p@a.zdn.vn/a',
    'https://a.zdn.vn:8443/a',
    'http://[',
  ])('refuses a redirect to %s', async (location) => {
    const s = setup(async () => respond(null, { status: 301, headers: { location } }));
    await expectCode(downloadMedia(ref(), undefined, s.deps), 'redirect_refused');
    expect(s.fetch).toHaveBeenCalledOnce();
  });

  it('refuses a redirect without a target or already followed by the fetcher', async () => {
    for (const res of [
      respond(null, { status: 302 }),
      respond(null, { status: 304, headers: { location: 'https://a.zdn.vn/' } }),
      { ...respond('x'), status: 200, redirected: true, headers: new Headers() },
    ]) {
      const s = setup(async () => res);
      await expectCode(downloadMedia(ref(), undefined, s.deps), 'redirect_refused');
      expect(s.fetch).toHaveBeenCalledOnce();
    }
  });

  it('stops a redirect loop after three hops', async () => {
    const s = setup(async () =>
      respond(null, { status: 301, headers: { location: 'https://a.zadn.vn/a' } }),
    );
    await expectCode(downloadMedia(ref(), undefined, s.deps), 'redirect_refused');
    expect(s.fetch).toHaveBeenCalledTimes(4);
  });

  it('fails other non-200 answers with a stable code', async () => {
    for (const status of [204, 206, 404, 500]) {
      const s = setup(async () => respond(null, { status }));
      await expectCode(downloadMedia(ref(), undefined, s.deps), 'http_error');
    }
  });

  it('refuses a declared Content-Length over maxBytes before reading the body', async () => {
    const getReader = vi.fn();
    const headers = new Headers({ 'content-length': '11' });
    const s = setup(async () => ({ status: 200, headers, body: { getReader } as never }));
    await expectCode(downloadMedia(ref(), { maxBytes: 10 }, s.deps), 'too_large');
    expect(getReader).not.toHaveBeenCalled();
    const over = setup(async () =>
      respond('x', { headers: { 'content-length': String(DEFAULT_MEDIA_MAX_BYTES + 1) } }),
    );
    await expectCode(downloadMedia(ref(), { maxBytes: 1e12 }, over.deps), 'too_large'); // capped
  });

  it('fails an unreadable Content-Length as bad_response, not too_large', async () => {
    for (const length of ['abc', '-1', '100, 100', '1e3']) {
      const s = setup(async () => respond('x', { headers: { 'content-length': length } }));
      await expectCode(downloadMedia(ref(), undefined, s.deps), 'bad_response');
    }
  });

  it('aborts a stream that outgrows maxBytes without a Content-Length', async () => {
    const chunks = [new Uint8Array(6), new Uint8Array(6), new Uint8Array(6)];
    let signal: AbortSignal | undefined;
    const s = setup(async (_url, init) => {
      signal = init.signal;
      return respond(stream(chunks, true));
    });
    await expectCode(downloadMedia(ref(), { maxBytes: 10 }, s.deps), 'too_large');
    expect(signal?.aborted).toBe(true);
    const exact = setup(async () => respond(stream(chunks.slice(0, 2).map((c) => c.fill(1)))));
    const got = await downloadMedia(ref(), { maxBytes: 12 }, exact.deps);
    expect(got.bytes).toEqual(new Uint8Array(12).fill(1));
  });

  it('fills a declared length in place and fails a body that disagrees with it', async () => {
    const parts = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])];
    const ok = setup(async () => respond(stream(parts), { headers: { 'content-length': '5' } }));
    const got = await downloadMedia(ref(), undefined, ok.deps);
    expect(got.bytes).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
    expect(got.bytes.buffer.byteLength).toBe(5); // one allocation of the declared size
    for (const length of ['4', '6']) {
      const s = setup(async () =>
        respond(stream(parts), { headers: { 'content-length': length } }),
      );
      await expectCode(downloadMedia(ref(), undefined, s.deps), 'bad_response');
    }
  });

  it('refuses an empty body or an error page as bad_content', async () => {
    const html = new TextEncoder().encode('\uFEFF \n<!DOCTYPE html><html>expired</html>');
    for (const res of [
      respond(null),
      respond(new Uint8Array(0)),
      respond('x', { headers: { 'content-length': '0' } }),
      respond('Link expired', { headers: { 'content-type': 'text/plain; charset=utf-8' } }),
      respond('%PDF', { headers: { 'content-type': 'TEXT/HTML' } }),
      respond(html, { headers: { 'content-type': 'image/jpeg' } }),
      respond('<html><body>404</body></html>'),
    ]) {
      const s = setup(async () => res);
      await expectCode(downloadMedia(ref(), undefined, s.deps), 'bad_content');
    }
    expect(looksLikeHtml(new TextEncoder().encode('%PDF-1.7 <html>'))).toBe(false);
  });

  it('times out a fetch that never answers and aborts its signal', async () => {
    let signal: AbortSignal | undefined;
    const s = setup(
      (_url, init) => {
        signal = init.signal;
        return new Promise(() => undefined); // ignores the signal
      },
      { timeoutMs: 5_000 },
    );
    const p = downloadMedia(ref(), undefined, s.deps);
    expect(s.scheduler.setTimeout).toHaveBeenCalledWith(expect.any(Function), 5_000);
    s.fire();
    await expectCode(p, 'timeout');
    expect(signal?.aborted).toBe(true);
  });

  it('times out a body that stalls', async () => {
    const s = setup(async () => respond(stream([new Uint8Array(1)], true)));
    const p = downloadMedia(ref(), undefined, s.deps);
    await new Promise((r) => setImmediate(r));
    s.fire();
    await expectCode(p, 'timeout');
  });

  it('maps a fetcher failure to fetch_failed without its message', async () => {
    const s = setup(async () => {
      throw new TypeError(`fetch failed: ${HREF}`);
    });
    await expectCode(downloadMedia(ref(), undefined, s.deps), 'fetch_failed');
    expect(s.due).toEqual([]);
  });
});
