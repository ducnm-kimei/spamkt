// HTTP test against a real Nest server listening on an ephemeral loopback port (no external calls).
// /healthz is a public, tenant-free liveness probe: it reads no tenant data and has no permission,
// so the four permission cases of definition-of-done §5 (in scope / 403 / 404 / other tenant) do not
// apply. They start with the first protected endpoint.
import type { AddressInfo } from 'node:net';
import 'reflect-metadata';
import {
  Controller,
  Get,
  Injectable,
  Module,
  Param,
  ParseIntPipe,
  type INestApplication,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.module.js';

const urlOf = (app: INestApplication) => {
  const { port } = app.getHttpServer().address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
};

describe('GET /healthz', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  const signals = ['SIGTERM', 'SIGINT'] as const;
  const listenersBefore = signals.map((s) => process.listenerCount(s));

  beforeAll(async () => {
    app = await createApp();
    await app.listen(0, '127.0.0.1');
    baseUrl = urlOf(app);
  });

  afterAll(async () => {
    await app?.close();
  });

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

  it('does not register process-wide signal listeners (main.ts does)', () => {
    expect(signals.map((s) => process.listenerCount(s))).toEqual(listenersBefore);
  });
});

// Guards the decorator toolchain: without emitDecoratorMetadata, class-token constructor injection
// silently yields undefined and pipes lose parameter types (the same metadata @nestjs/swagger reads).
describe('decorator metadata', () => {
  @Injectable()
  class Greeter {
    greet(n: number) {
      return `hello ${n}`;
    }
  }

  @Controller('probe')
  class ProbeController {
    constructor(private readonly greeter: Greeter) {}

    @Get(':n')
    probe(@Param('n', ParseIntPipe) n: number) {
      return { msg: this.greeter.greet(n), type: typeof n };
    }
  }

  @Module({ controllers: [ProbeController], providers: [Greeter] })
  class ProbeModule {}

  let app: INestApplication;

  beforeAll(async () => {
    app = await NestFactory.create(ProbeModule, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  it('emits design:paramtypes for constructors and handlers', () => {
    expect(Reflect.getMetadata('design:paramtypes', ProbeController)).toEqual([Greeter]);
    expect(Reflect.getMetadata('design:paramtypes', ProbeController.prototype, 'probe')).toEqual([
      Number,
    ]);
  });

  it('injects a provider by class without @Inject and converts params by type', async () => {
    const res = await fetch(`${urlOf(app)}/probe/7`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ msg: 'hello 7', type: 'number' });
    expect((await fetch(`${urlOf(app)}/probe/x`)).status).toBe(400);
  });
});
