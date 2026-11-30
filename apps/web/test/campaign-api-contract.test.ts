import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  CAMPAIGN_APPROVE_PATH,
  CAMPAIGN_CANCEL_PATH,
  CAMPAIGN_HISTORY_PATH,
  CAMPAIGN_PATH,
  CAMPAIGN_PAUSE_PATH,
  CAMPAIGN_RECIPIENTS_PATH,
  CAMPAIGN_REJECT_PATH,
  CAMPAIGN_REPORT_PATH,
  CAMPAIGN_RESUME_PATH,
  CAMPAIGN_SCHEDULE_PATH,
  CAMPAIGN_SUBMIT_PATH,
  CAMPAIGNS_PATH,
} from '../lib/campaign/queries';
import { SEGMENT_PATH, SEGMENT_PREVIEW_PATH, SEGMENTS_PATH } from '../lib/campaign/segment-queries';

const schema = readFileSync(new URL('../lib/api/schema.d.ts', import.meta.url), 'utf8');
it('has the report path in the generated schema', () => {
  expect(CAMPAIGN_REPORT_PATH).toBe('/campaigns/{id}/report');
  expect(schema).toContain(`'${CAMPAIGN_REPORT_PATH}':`);
});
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
it('has the segment paths in the generated schema', () => {
  expect(SEGMENTS_PATH).toBe('/segments');
  expect(SEGMENT_PATH).toBe('/segments/{id}');
  for (const path of [SEGMENTS_PATH, SEGMENT_PATH]) expect(schema).toContain(`'${path}':`);
});
it('has the segment preview path in the generated schema', () => {
  expect(SEGMENT_PREVIEW_PATH).toBe('/segments/preview');
  expect(schema).toContain(`'${SEGMENT_PREVIEW_PATH}':`);
});
it('has the create and patch operations for the wizard draft', () => {
  const block = (path: string) => {
    const start = schema.indexOf(`  '${path}': {`);
    return schema.slice(start, schema.indexOf('\n  };', start));
  };
  expect(block(CAMPAIGNS_PATH)).toContain("post: operations['createCampaign']");
  expect(block(CAMPAIGN_PATH)).toContain("patch: operations['patchCampaign']");
});
it('has the submit and schedule paths in the generated schema', () => {
  expect(CAMPAIGN_SUBMIT_PATH).toBe('/campaigns/{id}/submit');
  expect(CAMPAIGN_SCHEDULE_PATH).toBe('/campaigns/{id}/schedule');
  for (const path of [CAMPAIGN_SUBMIT_PATH, CAMPAIGN_SCHEDULE_PATH])
    expect(schema).toContain(`'${path}':`);
});
it('has the approve and reject paths in the generated schema', () => {
  expect(CAMPAIGN_APPROVE_PATH).toBe('/campaigns/{id}/approve');
  expect(CAMPAIGN_REJECT_PATH).toBe('/campaigns/{id}/reject');
  for (const path of [CAMPAIGN_APPROVE_PATH, CAMPAIGN_REJECT_PATH])
    expect(schema).toContain(`'${path}':`);
});
