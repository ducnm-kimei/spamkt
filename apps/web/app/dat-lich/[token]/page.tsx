import type { Metadata } from 'next';
import { PublicBookingPage } from '@/components/public-booking/public-booking-page';
import { translator as t } from '@/lib/i18n.server';

export const metadata: Metadata = {
  title: t('publicBooking.title'),
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default async function Page({ params }: Readonly<{ params: Promise<{ token: string }> }>) {
  const { token } = await params;
  return <PublicBookingPage key={token} token={token} />;
}
