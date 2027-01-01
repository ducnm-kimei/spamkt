// The inbox button asks the call dock (mounted once in the app shell) to place a call.
export const PLACE_CALL_EVENT = 'spamkt:place-call';

export function requestCall(conversationId: string): void {
  window.dispatchEvent(new CustomEvent(PLACE_CALL_EVENT, { detail: conversationId }));
}
