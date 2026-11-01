import { describe, expect, it } from 'vitest';
import { can } from '../lib/auth/use-me';
import { rememberBranch, resolveBranch } from '../lib/auth/branch-selection';
import { visibleNavItems, type NavItem } from '../components/app/nav';

const memory = () => {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
};
const branches = [
  { id: 'a', name: 'A' },
  { id: 'b', name: 'B' },
];

describe('resolveBranch', () => {
  it('uses the remembered branch of this user only while they still have it', () => {
    const store = memory();
    rememberBranch('u1', 'b', store);
    expect(resolveBranch('u1', branches, store)).toBe('b');
    expect(resolveBranch('u2', branches, store)).toBeNull();
    expect(resolveBranch('u1', [branches[0]!, { id: 'c', name: 'C' }], store)).toBeNull();
  });

  it('remembers "all branches" and a single branch is not a choice', () => {
    const store = memory();
    rememberBranch('u1', 'a', store);
    rememberBranch('u1', null, store);
    expect(resolveBranch('u1', branches, store)).toBeNull();
    expect(resolveBranch('u1', [branches[1]!], store)).toBe('b');
  });

  it('survives blocked storage', () => {
    const broken = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(() => rememberBranch('u1', 'a', broken)).not.toThrow();
    expect(resolveBranch('u1', branches, broken)).toBeNull();
    expect(resolveBranch('u1', branches, null)).toBeNull();
  });
});

describe('menu by permission', () => {
  const scope = { all: true, branchIds: [], assigned: false, own: false };
  const items: NavItem[] = [
    { key: 'home', href: '/' },
    { key: 'home', href: '/nv', permission: 'user.manage' },
  ];
  it('hides an item whose permission the user lacks', () => {
    expect(visibleNavItems({ permissions: {} }, items).map((i) => i.href)).toEqual(['/']);
    expect(visibleNavItems({ permissions: { 'user.manage': scope } }, items)).toHaveLength(2);
    expect(can({ permissions: {} }, 'user.manage')).toBe(false);
  });
});
