// S4-04a; US-BKG-18; Q-37: auto-approve rule. The tenant flag is off by default and the database
// CHECK keeps it false in S4; this function never approves while the flag is not exactly true.

export interface AutoApproveInput {
  autoApproveEnabled: boolean;
  isReturningCustomer: boolean;
  slotFree: boolean;
  requiresDoctor: boolean;
}

export function canAutoApprove(input: AutoApproveInput): boolean {
  if (input.autoApproveEnabled !== true) return false;
  return (
    input.isReturningCustomer === true && input.slotFree === true && input.requiresDoctor === false
  );
}
