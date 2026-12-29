// S6-05b: pure auto-pause decision for a running campaign. S35-02: a result Zalo never confirmed
// (`unknown`) counts against the threshold like a failed one.
export const AUTO_PAUSE_WINDOW = 20;
export const AUTO_PAUSE_MIN_RESULTS = 10;

export type AutoPauseReason = 'tenant_suspended' | 'channel_down' | 'error_rate';
export type AutoPauseDecision = { pause: false } | { pause: true; reason: AutoPauseReason };

export interface AutoPauseInput {
  /** Newest first; caller already dropped not_connected / channel_removed. */
  results: readonly ('sent' | 'failed' | 'unknown')[];
  thresholdPct: number;
  channelDown: boolean;
  tenantSuspended: boolean;
}

export function decideAutoPause(input: AutoPauseInput): AutoPauseDecision {
  if (input.tenantSuspended) return { pause: true, reason: 'tenant_suspended' };
  if (input.channelDown) return { pause: true, reason: 'channel_down' };
  const recent = input.results.slice(0, AUTO_PAUSE_WINDOW);
  const n = recent.length;
  if (n >= AUTO_PAUSE_MIN_RESULTS) {
    const bad = recent.filter((r) => r !== 'sent').length;
    if (bad * 100 > input.thresholdPct * n) return { pause: true, reason: 'error_rate' };
  }
  return { pause: false };
}
