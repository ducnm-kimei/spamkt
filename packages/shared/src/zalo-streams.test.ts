import { describe, expect, it } from 'vitest';
import {
  zaloEventsStreamKey,
  parseZaloEventsStreamKey,
  zaloGatewayGroup,
  zaloPinnedKey,
} from './zalo-streams.ts';

const id = '0199a000-0000-7000-8000-0000000000a1';
describe('Zalo stream contract', () => {
  it('normalizes account keys and gateway groups and round trips', () => {
    expect(zaloEventsStreamKey(id.toUpperCase())).toBe(`zalo:events:${id}`);
    expect(zaloPinnedKey(id.toUpperCase())).toBe(`zalo:events:pinned:${id}`);
    expect(zaloGatewayGroup(id.toUpperCase())).toBe(`gateway:${id}`);
    expect(parseZaloEventsStreamKey(zaloEventsStreamKey(id))).toBe(id);
  });
  it.each(['', 'dead', '../x', ` ${id}`, `${id}x`])('rejects invalid account ids (%j)', (input) => {
    for (const build of [zaloEventsStreamKey, zaloGatewayGroup, zaloPinnedKey]) {
      expect(() => build(input)).toThrow(TypeError);
      // Exact constant message also proves no supplied value is interpolated (including empty).
      expect(() => build(input)).toThrow(/^invalid channel account id$/);
    }
  });
  it.each([
    'zalo:events:dead',
    'zalo:events:streams',
    zaloPinnedKey(id),
    `zalo:events:${id.toUpperCase()}`,
    `zalo:events:${id}:attempts:gateway:${id}`,
    'zalo:events:',
  ])('ignores non-account keys (%s)', (key) => {
    expect(parseZaloEventsStreamKey(key)).toBeNull();
  });
});
