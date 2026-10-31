// Key material for provision_tenant (S1-16f; CLAUDE.md invariant 7). Generates the tenant DEK (v1)
// and the blind-index root, wraps both with the CURRENT master key exactly as CryptoService does
// (same AAD: purpose, tenant, key version, binding; same KCVs) and wipes the plain keys. Only the
// wrapped bytes and check values leave this function, so the database and logs never see a raw key.
import { randomBytes } from 'node:crypto';
import { KEY_BYTES, seal } from '../../../platform/crypto/envelope.js';
import { wrapNewIndexKey, type MasterKey } from '../../../platform/crypto/index-key.js';
import {
  dekCheckValue,
  type KeyProvider,
  keyCheckValue,
} from '../../../platform/crypto/key-provider.js';

/** AAD binding of DEK version 1 (CryptoService's dekBinding(1)). */
const DEK_V1_BINDING = 'tenant_encryption_keys.wrapped_dek_enc:1';

export interface ProvisionKeyMaterial {
  readonly masterKeyVersion: number;
  readonly masterKeyKcv: string;
  readonly wrappedDek: Buffer;
  readonly dekKcv: string;
  readonly wrappedIndexKey: Buffer;
  readonly indexKeyKcv: string;
}

/** Fresh wrapped DEK + index key for `tenantId` under the provider's current master key. */
export async function buildProvisionKeyMaterial(
  keys: KeyProvider,
  tenantId: string,
): Promise<ProvisionKeyMaterial> {
  const version = keys.currentVersion();
  const kcv = await keys.fingerprint(version);
  const key = await keys.masterKey(version);
  const dek = randomBytes(KEY_BYTES);
  try {
    if (keyCheckValue(key) !== kcv) throw new Error('master key does not match its fingerprint');
    const master: MasterKey = { version, kcv, key };
    const wrappedDek = seal(
      key,
      { purpose: 'dek', tenantId, keyVersion: 1, binding: DEK_V1_BINDING },
      dek,
    );
    const index = wrapNewIndexKey(master, tenantId);
    return {
      masterKeyVersion: version,
      masterKeyKcv: kcv,
      wrappedDek,
      dekKcv: dekCheckValue(dek),
      wrappedIndexKey: index.wrappedIndexKey,
      indexKeyKcv: index.indexKeyKcv,
    };
  } finally {
    dek.fill(0);
    key.fill(0);
  }
}
