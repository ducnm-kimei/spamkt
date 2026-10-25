// /push-check (S0-11f): development-only push diagnostic. Outside `next dev` it is a 404 (the
// API's /dev/push/* routes do not exist there either). Only the VAPID PUBLIC key crosses into the
// browser; the private key lives in the api container alone (compose.push.yaml).
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { translator as t } from '../../lib/i18n.server';
import { vapidPublicKeyFrom } from '../../lib/push-support';
import { UUID } from '../../lib/uuid'; // the service worker's own check of the same id
import { PushCheckClient } from './push-check-client';

export const metadata: Metadata = {
  title: t('pushCheck.title'),
  robots: { index: false, follow: false },
};

export default async function PushCheckPage({ searchParams }: PageProps<'/push-check'>) {
  if (process.env.NODE_ENV !== 'development') notFound();
  // The service worker opens /push-check?id=<uuid> when the test notification is tapped.
  const { id } = await searchParams;
  const opened = typeof id === 'string' && UUID.test(id);
  return <PushCheckClient publicKey={vapidPublicKeyFrom(process.env)} opened={opened} />;
}
