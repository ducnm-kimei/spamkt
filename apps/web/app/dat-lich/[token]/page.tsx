import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { getBrandInfo } from '@/lib/brand/brand-info.server';
import { PublicBookingPage } from '@/components/public-booking/public-booking-page';
import { translator as t } from '@/lib/i18n.server';

export async function generateMetadata(): Promise<Metadata> {
  const info = await getBrandInfo((await headers()).get('host'));
  const base = t('publicBooking.title');
  return {
    title: info?.name ? `${base} · ${info.name}` : base,
    robots: { index: false, follow: false },
    referrer: 'no-referrer',
  };
}

export default async function Page({ params }: Readonly<{ params: Promise<{ token: string }> }>) {
  const { token } = await params;
  return <PublicBookingPage key={token} token={token} />;
}
