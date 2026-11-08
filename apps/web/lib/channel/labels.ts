// Labels of the Kênh Zalo screens (wireframe channel-accounts.md notes 2, 4; brainstorm D6): a key
// under `channel` in messages/vi.json for each session state and reason code. A code the web does
// not know yet reads "Không rõ": the raw machine code is never shown. The state is never told by
// colour alone: each label comes with a glyph.
import type { SessionState } from '@spamkt/shared';
import {
  CircleCheck,
  CircleDashed,
  LoaderCircle,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';

const KNOWN_REASONS = [
  'listener_closed',
  'probe_timeout',
  'restart_budget_exhausted',
  'account_mismatch',
  'qr_expired',
  'qr_declined',
  'credentials_invalid',
  'taken_over',
] as const;
type KnownReason = (typeof KNOWN_REASONS)[number];

export const sessionStateKey = (state: SessionState) => `state.${state}` as const;

export function statusReasonKey(
  reason: string | null,
): `reason.${KnownReason | 'unknown' | 'none'}` {
  if (reason === null) return 'reason.none';
  return (KNOWN_REASONS as readonly string[]).includes(reason)
    ? `reason.${reason as KnownReason}`
    : 'reason.unknown';
}

/** Whether a reason has a label of its own (not "Không rõ", not empty). */
export const isKnownReason = (reason: string | null): boolean =>
  reason !== null && (KNOWN_REASONS as readonly string[]).includes(reason);

/** `null`: the branch has no active account. */
export function stateGlyph(state: SessionState | null, unconfirmed = false): string {
  if (state === null) return '○';
  if (state === 'connecting' || (state === 'connected' && unconfirmed)) return '◐';
  return state === 'connected' ? '●' : '⚠';
}

export function sessionTone(
  state: SessionState | null,
  unconfirmed = false,
): 'success' | 'warning' | 'neutral' {
  if (state === null) return 'neutral';
  return state === 'connected' && !unconfirmed ? 'success' : 'warning';
}

export function sessionIcon(state: SessionState | null, unconfirmed = false): LucideIcon {
  if (state === null) return CircleDashed;
  if (state === 'connecting' || (state === 'connected' && unconfirmed)) return LoaderCircle;
  return state === 'connected' ? CircleCheck : TriangleAlert;
}
