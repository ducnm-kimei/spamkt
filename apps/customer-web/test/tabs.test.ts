import { expect, it } from 'vitest';
import {
  ACCOUNT,
  activeTab,
  HOME,
  ORDERS,
  TAB_SEGMENTS,
  TABS,
  tabsFor,
  TREATMENTS,
} from '../lib/tabs';

it('lists the four tabs with the flag off', () => {
  expect(TABS.map((tab) => tab.id)).toEqual(['home', 'treatments', 'appointments', 'account']);
  expect(TABS.map((tab) => tab.href)).toEqual(['/', '/lieu-trinh', '/lich-hen', '/tai-khoan']);
});

it('swaps appointments for orders with the flag on', () => {
  expect(tabsFor(true)).toEqual([HOME, TREATMENTS, ORDERS, ACCOUNT]);
  expect(tabsFor(true).map((tab) => tab.href)).toEqual([
    '/',
    '/lieu-trinh',
    '/don-hang',
    '/tai-khoan',
  ]);
  expect(tabsFor(false)).toEqual(TABS);
});

it('knows every routable segment', () => {
  expect(TAB_SEGMENTS).toEqual(['lieu-trinh', 'lich-hen', 'tai-khoan', 'don-hang']);
});

it.each([
  ['/don-hang', true, 'orders'],
  ['/don-hang', false, undefined],
  ['/lich-hen/abc', true, undefined],
  ['/lich-hen/abc', false, 'appointments'],
  ['/don-hang-x', true, undefined],
] as const)('activeTab(%s, %s) is %s', (path, flag, expected) => {
  expect(activeTab(path, flag)).toBe(expected);
});
