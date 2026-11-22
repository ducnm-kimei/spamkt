// S3-19g (US-PUSH-01, -07, -08; brainstorm §3; invariants 2, 7): the pure rules of the notification
// preferences: which kinds a person sees, toggling, the quiet-hours draft and the preview copy.
import type { NotificationSettings } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { previewFor, quietDraftValid, toggleKind, visibleKinds } from '../lib/push/preferences';

const A = '0190b2c0-0000-7000-8000-000000000002';
const scope = (over: Record<string, unknown> = {}) => ({
  all: false,
  branchIds: [] as string[],
  assigned: false,
  own: false,
  ...over,
});
const me = (permissions: Record<string, ReturnType<typeof scope>>) =>
  ({ permissions }) as Parameters<typeof visibleKinds>[0];

const ALL5 = ['message', 'queue', 'mention', 'assigned', 'sla'];

describe('visibleKinds', () => {
  it.each([
    ['owner (chat.view all)', { 'chat.view': scope({ all: true }) }, ALL5],
    [
      'sale with chat.queue',
      { 'chat.view': scope({ assigned: true }), 'chat.queue': scope({ assigned: true }) },
      ALL5,
    ],
    [
      'ktv with only assigned chat.view',
      { 'chat.view': scope({ assigned: true }) },
      ['message', 'mention', 'assigned', 'sla'],
    ],
    ['manager of branch A', { 'chat.view': scope({ branchIds: [A] }) }, ALL5],
  ])('%s', (_name, permissions, expected) => {
    expect(visibleKinds(me(permissions))).toEqual(expected);
  });
});

describe('toggleKind', () => {
  const base: NotificationSettings = {
    pushEnabled: true,
    kindsDisabled: ['queue'],
    quietEnabled: false,
    quietStart: null,
    quietEnd: null,
  };

  it('keeps a hidden disabled kind, adds without duplicates and keeps a stable order', () => {
    const off = toggleKind(base, 'mention', false);
    expect(off.kindsDisabled).toEqual(['queue', 'mention']);
    expect(toggleKind(off, 'mention', false).kindsDisabled).toEqual(['queue', 'mention']);
    expect(toggleKind({ ...base, kindsDisabled: ['sla'] }, 'message', false).kindsDisabled).toEqual(
      ['message', 'sla'],
    );
    expect(toggleKind(off, 'mention', true).kindsDisabled).toEqual(['queue']);
    expect(off.pushEnabled).toBe(true);
  });

  it('keeps shift kinds already disabled and never duplicates them', () => {
    const settings = { ...base, kindsDisabled: ['shift_changed', 'sla'] as const };
    const off = toggleKind(
      { ...base, kindsDisabled: [...settings.kindsDisabled] },
      'mention',
      false,
    );
    expect(off.kindsDisabled).toEqual(['mention', 'sla', 'shift_changed']);
    expect(toggleKind(off, 'mention', true).kindsDisabled).toEqual(['sla', 'shift_changed']);
    expect(toggleKind(off, 'sla', false).kindsDisabled).toEqual([
      'mention',
      'sla',
      'shift_changed',
    ]);
  });
});

describe('quietDraftValid', () => {
  it.each([
    [{ quietEnabled: false, quietStart: null, quietEnd: null }, true],
    [{ quietEnabled: true, quietStart: '22:00', quietEnd: '07:00' }, true],
    [{ quietEnabled: true, quietStart: '08:00', quietEnd: '08:00' }, false],
    [{ quietEnabled: true, quietStart: '08:00', quietEnd: null }, false],
    [{ quietEnabled: true, quietStart: null, quietEnd: null }, false],
  ])('%j -> %s', (draft, valid) => {
    expect(quietDraftValid(draft)).toBe(valid);
  });
});

describe('previewFor', () => {
  // Fixed copy; source: apps/api/src/modules/push/push-payload.ts (not importable from the web).
  it('privacy on shows only the generic copy', () => {
    const preview = previewFor(true);
    expect(JSON.stringify(preview)).not.toContain('Tên khách');
    expect(preview).toEqual({ title: 'spamkt', body: 'Bạn có tin nhắn mới' });
  });
  it('privacy off shows a sample name key and the fixed body', () => {
    const preview = previewFor(false);
    expect(preview.body).toBe('Tin nhắn mới');
    expect(preview).toHaveProperty('titleKey', 'previewSampleName');
  });
});
