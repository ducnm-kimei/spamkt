// S6-05b: pure auto-pause decision for a running campaign.
export const AUTO_PAUSE_WINDOW = 20;
export const AUTO_PAUSE_MIN_RESULTS = 10;

export type AutoPauseReason = 'tenant_suspended' | 'channel_down' | 'error_rate';
export type AutoPauseDecision = { pause: false } | { pause: true; reason: AutoPauseReason };

export interface AutoPauseInput {
  /** Newest first; caller already dropped not_connected / channel_removed. */
  results: readonly ('sent' | 'failed')[];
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
    const failed = recent.filter((r) => r === 'failed').length;
    if (failed * 100 > input.thresholdPct * n) return { pause: true, reason: 'error_rate' };
  }
  return { pause: false };
}
