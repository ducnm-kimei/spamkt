// Real codec and store with fixed in-memory queries; no Postgres or Zalo access.
import { describe, expect, it, vi } from 'vitest';
import {
  keyCheckValue,
  dekCheckValue,
  seal,
  parseCryptoConfig,
  type StoredDek,
} from '@spamkt/shared/crypto';
import { GatewayDbError, type GatewayDb, type TenantQueries } from '../db/gateway-db.js';
import { DbCredentialStore } from './db-credentials.js';

const scope = {
  tenantId: '0199c000-0000-7000-8000-000000000001',
  channelAccountId: '0199c000-0000-7000-8000-0000000000a1',
};
const credentials = { imei: 'fixture-imei', userAgent: 'fixture-agent', cookie: [] };
function setup(text = JSON.stringify(credentials)) {
  const parsed = parseCryptoConfig({}, false);
  if (!parsed.ok) throw new Error('test crypto configuration');
  const master = parsed.value.masterKey(),
    dek = Buffer.alloc(32, 87);
  let enc: Buffer;
  let record: StoredDek;
  const plain = Buffer.from(text);
  try {
    record = {
      keyVersion: 1,
      masterKeyVersion: 1,
      masterKeyKcv: keyCheckValue(master),
      dekKcv: dekCheckValue(dek),
      wrappedDek: seal(
        master,
        {
          purpose: 'dek',
          tenantId: scope.tenantId,
          keyVersion: 1,
          binding: 'tenant_encryption_keys.wrapped_dek_enc:1',
        },
        dek,
      ),
    };
    enc = seal(
      dek,
      {
        purpose: 'data',
        tenantId: scope.tenantId,
        keyVersion: 1,
        binding: `channel_accounts.session_enc:${scope.channelAccountId}`,
      },
      plain,
    );
  } finally {
    master.fill(0);
    dek.fill(0);
    plain.fill(0);
  }
  const q: TenantQueries = {
    readIdentity: async () => null,
    readSession: vi.fn(async () => ({ sessionEnc: enc, sessionKeyVersion: 1, selfUid: null })),
    dekVersion: vi.fn(async () => record),
    latestDek: async () => record,
    writeSession: async () => 1,
    lastContactSync: async () => null,
    upsertContacts: async () => 0,
    markContactsGone: async () => 0,
    groupsToPull: async () => [],
    markHistoryPulled: async () => 0,
  };
  const db: GatewayDb = {
    listAccounts: async () => [],
    close: async () => undefined,
    withTenant: async (tenantId, fn) => {
      expect(tenantId).toBe(scope.tenantId);
      return fn(q);
    },
  };
  return { store: new DbCredentialStore(db, parsed.value), q, enc };
}
describe('DB credential read failures', () => {
  it.each(['readSession', 'dekVersion'] as const)(
    'preserves transient DB_FAILED from %s and succeeds on retry',
    async (method) => {
      const { store, q } = setup();
      const error = new GatewayDbError('DB_FAILED');
      vi.mocked(q[method]).mockRejectedValueOnce(error);
      await expect(store.load(scope)).rejects.toBe(error);
      await expect(store.load(scope)).resolves.toEqual(credentials);
    },
  );
  it.each(['{invalid-json', '{}'])(
    'classifies malformed plaintext as unreadable without exposing it',
    async (text) => {
      const { store } = setup(text);
      await expect(store.load(scope)).rejects.toMatchObject({
        code: 'CREDENTIALS_DECRYPT_FAILED',
        message: 'Zalo session credentials: CREDENTIALS_DECRYPT_FAILED',
      });
    },
  );
  it('still rejects authentication failures as unreadable credentials', async () => {
    const { store, enc } = setup();
    enc[enc.length - 1] = enc[enc.length - 1]! ^ 1;
    await expect(store.load(scope)).rejects.toMatchObject({ code: 'CREDENTIALS_DECRYPT_FAILED' });
  });
});

it('maps the account identity unique conflict to a safe credential error', async () => {
  const { store, q } = setup();
  q.writeSession = async () => {
    throw new GatewayDbError('ACCOUNT_IN_USE');
  };
  await expect(
    store.save(scope, credentials, { selfUid: '123', displayName: 'Private Name' }),
  ).rejects.toMatchObject({
    code: 'CREDENTIALS_ACCOUNT_IN_USE',
    message: 'CREDENTIALS_ACCOUNT_IN_USE',
  });
});
