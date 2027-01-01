// The signed-in customer's calls (S36-03): /portal/me/calls*. Only a branch id is ever sent; who the
// customer is comes from the session (CLAUDE.md invariant 1).
import { ME_KEY } from './booking';
import { call, callVoid, portalClient } from './public';

/** Under ME_KEY, so signing out drops it with the rest of the customer's data. */
export const CALL_KEY = [...ME_KEY, 'call'] as const;

export function currentCall() {
  return call(() => portalClient().GET('/portal/me/calls/current'));
}

export function getCall(id: string) {
  return call(() => portalClient().GET('/portal/me/calls/{id}', { params: { path: { id } } }));
}

export function startCall(branchId: string) {
  return call(() => portalClient().POST('/portal/me/calls', { body: { branchId } }));
}

export function acceptCall(id: string) {
  return call(() =>
    portalClient().POST('/portal/me/calls/{id}/accept', { params: { path: { id } } }),
  );
}

export function endCall(id: string) {
  return callVoid(() =>
    portalClient().POST('/portal/me/calls/{id}/end', { params: { path: { id } } }),
  );
}
