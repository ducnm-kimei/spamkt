// HTTP test against a real Nest server listening on an ephemeral loopback port (no external calls).
// /healthz is a public, tenant-free liveness probe: it reads no tenant data and has no permission,
// so the four permission cases of definition-of-done §5 (in scope / 403 / 404 / other tenant) do not
// apply. They start with the first protected endpoint.
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.module.js';

let app: NestExpressApplication;
let baseUrl: string;

beforeAll(async () => {
  app = await createApp();
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await app?.close();
});

describe('GET /healthz', () => {
  it('returns 200 with exactly {"status":"ok"} as JSON', async () => {
    const res = await fetch(`${baseUrl}/healthz`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json\b/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-powered-by')).toBeNull();
    expect(await res.text()).toBe('{"status":"ok"}');
  });

  it('answers HEAD as well (load balancer probes)', async () => {
    const res = await fetch(`${baseUrl}/healthz`, { method: 'HEAD' });
    expect(res.status).toBe(200);
  });

  it.each([
    ['POST', '/healthz'],
    ['GET', '/healthz/extra'],
    ['GET', '/api/healthz'],
    ['GET', '/'],
  ])('%s %s is not a route (404)', async (method, path) => {
    const res = await fetch(`${baseUrl}${path}`, { method });
    expect(res.status).toBe(404);
  });
});
