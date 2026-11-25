import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { CAMPAIGNS_PATH } from '../lib/campaign/queries';

const schema = readFileSync(new URL('../lib/api/schema.d.ts', import.meta.url), 'utf8');
it('uses paths present in the generated schema', () => {
  expect(CAMPAIGNS_PATH).toBe('/campaigns');
  expect(schema).toContain("'/campaigns':");
  expect(schema).toContain("'/campaigns/{id}':");
});
