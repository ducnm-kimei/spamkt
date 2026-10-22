// CryptoModule wiring (S0-06d), without a database: CryptoService is injectable through
// CryptoModule and AppModule, and neither serializing nor inspecting it shows the master key.
import { inspect } from 'node:util';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { ApiConfigModule, loadApiConfig } from '../../src/platform/config/config.module.js';
import { CryptoModule } from '../../src/platform/crypto/crypto.module.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { loggerModule } from '../../src/platform/logger/http-logging.js';
import { TenantModule } from '../../src/platform/tenant/tenant.js';
import { createLogger } from '@spamkt/logger';

describe('CryptoModule (Nest)', () => {
  const config = loadApiConfig({
    NODE_ENV: 'test',
    DB_HOST: 'db',
    DB_NAME: 'spamkt',
    DB_PASSWORD: 'unused-by-crypto',
  });

  it.each([
    ['CryptoModule', CryptoModule],
    ['AppModule', AppModule],
  ])('provides CryptoService through %s', async (_name, feature) => {
    const app = await NestFactory.createApplicationContext(
      // AppModule's DatabaseLifecycle needs LOGGER and HealthModule TENANT_RESOLVER, which
      // createApp() provides globally.
      {
        module: feature,
        imports: [
          ApiConfigModule.forRoot(config),
          loggerModule(createLogger('silent')),
          TenantModule.forRoot(),
        ],
      },
      { logger: false, abortOnError: false },
    );
    try {
      expect(app.get(CryptoService, { strict: false })).toBeInstanceOf(CryptoService);
      const texts = `${JSON.stringify(app.get(CryptoService, { strict: false }))}${inspect(
        app.get(CryptoService, { strict: false }),
        { showHidden: true, depth: 5 },
      )}`;
      const master = config.crypto.masterKey();
      expect(texts).not.toContain(master.toString('base64'));
      expect(texts).not.toContain(master.toString('hex'));
      master.fill(0);
    } finally {
      await app.close();
    }
  });
});
