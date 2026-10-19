// Envelope encryption for feature modules: import CryptoModule and inject CryptoService. KeyProvider
// and the key repository stay internal; no controller or endpoint (rotation has no public API).
import { Module } from '@nestjs/common';
import { CryptoService } from './crypto.service.js';
import { KEY_PROVIDER } from './key-provider.js';
import { TenantKeyRepository } from './tenant-key.repository.js';

@Module({
  providers: [KEY_PROVIDER, TenantKeyRepository, CryptoService],
  exports: [CryptoService],
})
export class CryptoModule {}
