import { expect, it } from 'vitest';
import { kindSelectable } from '../lib/campaign/continuous';
import { CONTINUOUS_UI_COMPLETE } from '../lib/campaign/rollout';

it('allows event campaigns with the completed UI gate and birthday producer enabled', () => {
  expect(CONTINUOUS_UI_COMPLETE).toBe(true);
  expect(kindSelectable('event')).toBe(true);
});
