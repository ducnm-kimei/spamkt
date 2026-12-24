import {
  normalizePhone,
  type PortalAuthPurpose,
  type PortalAuthRegisterRequest,
} from '@spamkt/shared';
import { call, callVoid, portalClient } from './public';

export function phoneOrNull(input: string): string | undefined {
  return normalizePhone(input);
}

export function portalAuth(fetchImpl?: typeof fetch) {
  return {
    start(phone: string, purpose: PortalAuthPurpose) {
      return call(() =>
        portalClient(fetchImpl).POST('/portal/auth/start', { body: { phone, purpose } }),
      );
    },
    verify(phone: string, purpose: PortalAuthPurpose, code: string) {
      return call(() =>
        portalClient(fetchImpl).POST('/portal/auth/verify', { body: { phone, purpose, code } }),
      );
    },
    login(phone: string, password: string) {
      return callVoid(() =>
        portalClient(fetchImpl).POST('/portal/auth/login', { body: { phone, password } }),
      );
    },
    reset(ticket: string, password: string) {
      return callVoid(() =>
        portalClient(fetchImpl).POST('/portal/auth/reset', { body: { ticket, password } }),
      );
    },
    register(input: PortalAuthRegisterRequest) {
      return callVoid(() => portalClient(fetchImpl).POST('/portal/auth/register', { body: input }));
    },
    logout() {
      return callVoid(() => portalClient(fetchImpl).POST('/portal/auth/logout'));
    },
    changePassword(currentPassword: string, newPassword: string) {
      return callVoid(() =>
        portalClient(fetchImpl).POST('/portal/auth/change-password', {
          body: { currentPassword, newPassword },
        }),
      );
    },
    me() {
      return call(() => portalClient(fetchImpl).GET('/portal/me'));
    },
  };
}
