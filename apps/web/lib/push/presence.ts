'use client';
// S3-19b (US-PUSH-03; brainstorm 3.2; invariants 2, 7): which conversation this tab reports as
// open. Only an id travels, only while the tab is visible; it can only lower the caller's pushes.
import { useSyncExternalStore } from 'react';
import { useRealtimePresence } from '@/lib/realtime/realtime-provider';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The id to report (lower-case) while the tab is visible; `null` otherwise or for a non-UUID. */
export function presenceValue(
  conversationId: string | null,
  visibility: DocumentVisibilityState,
): string | null {
  if (visibility !== 'visible' || conversationId === null) return null;
  if (!UUID.test(conversationId)) return null;
  return conversationId.toLowerCase();
}

const watchVisibility = (onChange: () => void) => {
  document.addEventListener('visibilitychange', onChange);
  return () => document.removeEventListener('visibilitychange', onChange);
};
const readVisibility = (): DocumentVisibilityState => document.visibilityState;
const serverVisibility = (): DocumentVisibilityState => 'hidden';

export function useDocumentVisibility(): DocumentVisibilityState {
  return useSyncExternalStore(watchVisibility, readVisibility, serverVisibility);
}

export function usePushPresence(conversationId: string | null): void {
  useRealtimePresence(presenceValue(conversationId, useDocumentVisibility()));
}
