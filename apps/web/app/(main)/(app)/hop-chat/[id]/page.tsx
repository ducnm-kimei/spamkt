import { notFound } from 'next/navigation';
import { ConversationView } from '@/components/inbox/conversation-view';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// One open conversation (S2-17c). `key` starts every id afresh (scroll, marked-read state).
export default async function Page({ params }: Readonly<{ params: Promise<{ id: string }> }>) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  return <ConversationView key={id} id={id} />;
}
