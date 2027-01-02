// The inbox button asks the call dock (mounted once in the app shell) to place a call.
export const PLACE_CALL_EVENT = 'spamkt:place-call';

export function requestCall(conversationId: string): void {
  window.dispatchEvent(new CustomEvent(PLACE_CALL_EVENT, { detail: conversationId }));
}

// The duty bar asks the same dock to call the customer of a pending callback.
export const CALL_BACK_EVENT = 'spamkt:call-back';

export function requestCallBack(callId: string): void {
  window.dispatchEvent(new CustomEvent(CALL_BACK_EVENT, { detail: callId }));
}
