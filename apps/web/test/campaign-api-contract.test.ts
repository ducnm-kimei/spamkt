import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  CAMPAIGN_CANCEL_PATH,
  CAMPAIGN_HISTORY_PATH,
  CAMPAIGN_PATH,
  CAMPAIGN_PAUSE_PATH,
  CAMPAIGN_RECIPIENTS_PATH,
  CAMPAIGN_RESUME_PATH,
  CAMPAIGNS_PATH,
} from '../lib/campaign/queries';

const schema = readFileSync(new URL('../lib/api/schema.d.ts', import.meta.url), 'utf8');
it('uses paths present in the generated schema', () => {
  expect(CAMPAIGNS_PATH).toBe('/campaigns');
  expect(schema).toContain("'/campaigns':");
  expect(schema).toContain("'/campaigns/{id}':");
});
it('has the pause and resume paths in the generated schema', () => {
  expect(schema).toContain(`'${CAMPAIGN_PAUSE_PATH}':`);
  expect(schema).toContain(`'${CAMPAIGN_RESUME_PATH}':`);
});
it('has the detail, history and cancel paths in the generated schema', () => {
  for (const path of [CAMPAIGN_PATH, CAMPAIGN_HISTORY_PATH, CAMPAIGN_CANCEL_PATH])
    expect(schema).toContain(`'${path}':`);
});
it('has the recipients path in the generated schema', () => {
  expect(CAMPAIGN_RECIPIENTS_PATH).toBe('/campaigns/{id}/recipients');
  expect(schema).toContain(`'${CAMPAIGN_RECIPIENTS_PATH}':`);
});
