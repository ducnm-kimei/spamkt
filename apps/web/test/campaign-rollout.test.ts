import { expect, it } from 'vitest';
import { kindSelectable } from '../lib/campaign/continuous';
import { CONTINUOUS_UI_COMPLETE } from '../lib/campaign/rollout';

it('completes the UI gate while the shared producer gate still disables event campaigns', () => {
  expect(CONTINUOUS_UI_COMPLETE).toBe(true);
  expect(kindSelectable('event')).toBe(false);
});
