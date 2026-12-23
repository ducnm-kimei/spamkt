'use client';
// S32-06b: Cài đặt › Voucher. The catalogue is the whole spa's, so only scope `all` of
// booking.settings gets the screen (display only: the API checks again).
import { ForbiddenPage } from '@/components/app/status-page';
import { SettingsFrame } from '@/components/settings/settings-frame';
import { useMe } from '@/lib/auth/use-me';
import { isBookingAll } from '@/lib/booking/access';
import { VoucherPanel } from './voucher-panel';

export function VoucherSettingsPage() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !isBookingAll(me.data)) return <ForbiddenPage />;
  return (
    <SettingsFrame me={me.data} current="/cai-dat/voucher">
      <VoucherPanel />
    </SettingsFrame>
  );
}
