// S3-19g (US-PUSH-01, -07, -08; brainstorm §3.7; invariants 2, 7): the pure rules of Settings →
// Thông báo, preferences half: which kinds a person is offered, toggling one kind, whether a quiet
// hours draft can be sent, and the lock-screen preview copy. Display rules only; the API checks.
import {
  notificationSettingsSchema,
  PUSH_DISABLEABLE_KINDS,
  PUSH_SETTING_KINDS,
  type NotificationSettings,
} from '@spamkt/shared';
import { can, type Me } from '../auth/use-me';

export type PushSettingKind = (typeof PUSH_SETTING_KINDS)[number];

/** Kinds this person can receive, in the fixed display order. `queue` only for who sees the queue. */
export function visibleKinds(me: Pick<Me, 'permissions'>): PushSettingKind[] {
  const view = me.permissions['chat.view'];
  const sees =
    can(me, 'chat.queue') || (view !== undefined && (view.all || view.branchIds.length > 0));
  return PUSH_SETTING_KINDS.filter((kind) => kind !== 'queue' || sees);
}

/** Returns the settings with one kind on or off; hidden kinds already off stay off, no duplicates. */
export function toggleKind(
  settings: NotificationSettings,
  kind: PushSettingKind,
  on: boolean,
): NotificationSettings {
  const disabled = new Set(settings.kindsDisabled);
  if (on) disabled.delete(kind);
  else disabled.add(kind);
  return { ...settings, kindsDisabled: PUSH_DISABLEABLE_KINDS.filter((k) => disabled.has(k)) };
}

/** Same check the API applies: off is valid; on needs two different HH:MM values. */
export function quietDraftValid(
  draft: Pick<NotificationSettings, 'quietEnabled' | 'quietStart' | 'quietEnd'>,
): boolean {
  return notificationSettingsSchema.safeParse({
    pushEnabled: true,
    kindsDisabled: [],
    ...draft,
  }).success;
}

export type PushPreview =
  { title: string; body: string } | { titleKey: 'previewSampleName'; body: string };

/** Fixed copy; source: apps/api/src/modules/push/push-payload.ts (not importable from the web). */
export function previewFor(privacy: boolean): PushPreview {
  return privacy
    ? { title: 'spamkt', body: 'Bạn có tin nhắn mới' }
    : { titleKey: 'previewSampleName', body: 'Tin nhắn mới' };
}
