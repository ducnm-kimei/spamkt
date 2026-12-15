// S15-12a: table test of the pure multi-branch chat expectation table (support/multi-branch-
// expectations.ts). No database, no server: every expected value below is written by hand from
// permissions.md §2 (a branch-scoped role sees an account's threads when its branch is in the
// account's branch list, ADR 0003 M1) and the S15-04a push proof, never from production code.
import { describe, expect, it } from 'vitest';
import {
  accountBranches,
  expectedChat,
  expectedSend,
  type MbAccount,
  type MbRole,
} from './multi-branch-expectations.js';

const ROLES: readonly MbRole[] = ['owner', 'managerQ1', 'managerQ3', 'saleQ1', 'saleQ3'];
const ALL_ROLES: readonly MbRole[] = [...ROLES, 'otherTenant', 'noRole'];
const ACCOUNTS: readonly MbAccount[] = ['P', 'S', 'R'];
const STATES: readonly boolean[] = [false, true];
const GRID = ACCOUNTS.flatMap((a) => STATES.map((s) => [a, s] as const));
const MATRIX = ALL_ROLES.flatMap((r) => GRID.map(([a, s]) => [r, a, s] as const));

describe('accountBranches', () => {
  it('P is Q.1 only, R is Q.3 only, S is Q.1 plus Q.3 while linked', () => {
    expect([...accountBranches('P', true)]).toEqual(['q1']);
    expect([...accountBranches('R', false)]).toEqual(['q3']);
    expect([...accountBranches('S', false)]).toEqual(['q1']);
    expect([...accountBranches('S', true)].sort()).toEqual(['q1', 'q3']);
  });
});

describe('expectedChat', () => {
  it.each(GRID)('owner sees %s (linked=%s)', (account, linked) => {
    expect(expectedChat('owner', account, linked)).toMatchObject({ visible: true, detail: 200 });
  });

  it('managerQ3 on S: hidden without push while unlinked, visible with push once linked', () => {
    const hidden = { visible: false, detail: 404, pushNone: true };
    expect(expectedChat('managerQ3', 'S', false)).toMatchObject(hidden);
    const shown = { visible: true, pushAtLeastOne: true };
    expect(expectedChat('managerQ3', 'S', true)).toMatchObject(shown);
  });

  it.each(STATES)('managerQ3 never sees P (linked=%s); send is 404', (linked) => {
    expect(expectedChat('managerQ3', 'P', linked).detail).toBe(404);
    expect(expectedSend('managerQ3', 'P', linked)).toBe(404);
  });

  it.each(STATES)('managerQ1 never sees R (linked=%s)', (linked) => {
    expect(expectedChat('managerQ1', 'R', linked).detail).toBe(404);
  });

  it.each(STATES)('saleQ3 sees and lists R (linked=%s)', (linked) => {
    expect(expectedChat('saleQ3', 'R', linked)).toMatchObject({ visible: true, listed: true });
  });

  it('saleQ1 still sees S after the Q.3 link', () => {
    expect(expectedChat('saleQ1', 'S', true)).toMatchObject({ visible: true, listed: true });
  });

  it.each(GRID)(
    'otherTenant on %s (linked=%s): 404, nothing listed, send 404',
    (account, linked) => {
      expect(expectedChat('otherTenant', account, linked)).toMatchObject({
        visible: false,
        detail: 404,
        listed: null,
        realtime: null,
      });
      expect(expectedSend('otherTenant', account, linked)).toBe(404);
    },
  );

  it.each(GRID)('noRole on %s (linked=%s): 403, send not asserted', (account, linked) => {
    expect(expectedChat('noRole', account, linked)).toMatchObject({
      visible: false,
      detail: 403,
      listed: null,
      realtime: null,
    });
    expect(expectedSend('noRole', account, linked)).toBeNull();
  });

  it.each(['managerQ3', 'saleQ3'] as const)('%s loses S when the link is revoked', (role) => {
    expect(expectedChat(role, 'S', true).visible).toBe(true);
    expect(expectedChat(role, 'S', false).visible).toBe(false);
  });

  it.each(MATRIX)(
    '%s × %s (linked=%s): pushNone is !visible and detail 200 iff visible',
    (role, account, linked) => {
      const e = expectedChat(role, account, linked);
      expect(e.pushNone).toBe(!e.visible);
      expect(e.detail === 200).toBe(e.visible);
      if (e.pushAtLeastOne) expect(role).toBe('managerQ3');
    },
  );
});

describe('expectedSend', () => {
  it.each(GRID)('owner sends on %s (linked=%s)', (account, linked) => {
    expect(expectedSend('owner', account, linked)).toBe(202);
  });

  it('managerQ3 on S: 404 unlinked, not asserted once linked', () => {
    expect(expectedSend('managerQ3', 'S', false)).toBe(404);
    expect(expectedSend('managerQ3', 'S', true)).toBeNull();
  });
});
