'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Me } from '@/lib/auth/use-me';
import { can } from '@/lib/auth/use-me';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { useTenantBooking } from '@/lib/booking/tenant-booking';
import { refreshNewestMessages } from './queries';

export type BookingLinkError = 'disabled' | 'notAllowed' | 'forbidden' | 'notFound' | 'generic';

export function bookingLinkErrorOf(error: unknown): BookingLinkError {
  if (!(error instanceof ApiError)) return 'generic';
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'notFound';
  if (error.status === 409 && error.code === 'BOOKING_DISABLED') return 'disabled';
  if (error.status === 422 && error.code === 'BOOKING_LINK_NOT_ALLOWED') return 'notAllowed';
  return 'generic';
}

export function useBookingLinkVisible(me: Me | undefined): boolean {
  const entitled =
    me !== undefined &&
    can(me, 'appointment.create') &&
    can(me, 'chat.send') &&
    can(me, 'customer.view');
  const canConfigure = me !== undefined && can(me, 'booking.settings');
  const booking = useTenantBooking(entitled && canConfigure);
  if (!entitled) return false;
  return !canConfigure || booking.data?.publicEnabled !== false;
}

export function useSendBookingLink(conversationId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (externalMessageId: string) => {
      await unwrap(
        session.api().POST('/conversations/{id}/booking-link', {
          params: { path: { id: conversationId } },
          body: { externalMessageId },
        }),
      );
    },
    onSettled: () =>
      refreshNewestMessages(client, session.api(), conversationId).catch(() => undefined),
  });
}
