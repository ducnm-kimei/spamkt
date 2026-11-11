import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PUSH_PLATFORM_VALUES } from '@spamkt/shared';
import { PUSH_PLATFORMS } from '../../src/db/schema/index.js';

const dir = new URL('../../src/modules/push/', import.meta.url);
const rules = [
  /logger/,
  /console\./,
  /withPlatform/,
  /(?:modules\/auth|\.\.\/auth)\/sessions\.repository/,
];
const violations = (text: string) => rules.filter((rule) => rule.test(text));
const listProjection = (text: string) =>
  /function listLive\b[\s\S]*?SELECT([\s\S]*?)FROM/.exec(text)?.[1];
describe('push source boundary', () => {
  it('forbids unsafe dependencies and secret list projections', () => {
    const files = readdirSync(dir).filter(
      (f) => f.endsWith('.ts') && !f.startsWith('dev-push') && f !== 'push-payload.ts',
    );
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const file of files)
      expect(violations(readFileSync(new URL(file, dir), 'utf8')), file).toEqual([]);
    const projection = listProjection(
      readFileSync(new URL('push-subscriptions.repository.ts', dir), 'utf8'),
    );
    expect(projection).toBeDefined();
    expect(projection).not.toMatch(/endpoint_enc|p256dh_enc|auth_enc|endpoint_bidx|\*/);
    expect(PUSH_PLATFORM_VALUES).toEqual(PUSH_PLATFORMS);
    expect(fileURLToPath(dir)).toContain('/modules/push/');
  });
  it.each([
    'logger.info(x)',
    'console.log(x)',
    'withPlatform(x)',
    "import x from '../auth/sessions.repository.js'",
  ])('detects a forbidden sample %#', (text) => expect(violations(text)).toHaveLength(1));
  it.each(['endpoint_enc', 'p256dh_enc', 'auth_enc'])('detects secret projection %s', (column) => {
    expect(
      listProjection(`function listLive() { SELECT ${column} FROM push_subscriptions }`),
    ).toMatch(/endpoint_enc|p256dh_enc|auth_enc/);
  });
});
