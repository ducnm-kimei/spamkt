// The owner's channel alerts (US-CH-07; wireframe note 14; brainstorm D10). Pure: the bar calls it
// on every clock tick, because "disconnected for more than 5 minutes" has no event of its own.
import { CHANNEL_DEGRADED_AFTER_MS, type ChannelHealthItem } from '@spamkt/shared';

const ALWAYS = new Set<ChannelHealthItem['sessionState']>(['qr_required', 'taken_over', 'blocked']);

type AlertItem = Pick<ChannelHealthItem, 'sessionState' | 'statusChangedAt'>;

/** Items that need the owner, in input order. An unparsable `statusChangedAt` counts as one. */
export function ownerAlertsOf<T extends AlertItem>(items: readonly T[], now: Date): T[] {
  return items.filter((item) => {
    if (ALWAYS.has(item.sessionState)) return true;
    if (item.sessionState !== 'disconnected') return false;
    const age = now.getTime() - Date.parse(item.statusChangedAt);
    return !Number.isFinite(age) || age > CHANNEL_DEGRADED_AFTER_MS;
  });
}

/** A new state change gives a new key: a dismissed alert comes back when the state moves again. */
export const alertKey = (item: Pick<ChannelHealthItem, 'id' | 'statusChangedAt'>) =>
  `${item.id}:${item.statusChangedAt}`;
