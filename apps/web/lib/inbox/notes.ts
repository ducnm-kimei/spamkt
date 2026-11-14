'use client';
// S3-17e; US-INB-11; brainstorm §3.5; invariant 2 and 7: the internal notes of the open
// conversation. A separate stream with its own cursor (merged with the messages by threadItemsOf);
// the API scopes every read, and `canDelete` is only its display flag (the delete route checks
// again). A note's text is never logged, toasted or stored outside the query cache.
import {
  CHAT_NOTE_ERROR_CODES,
  INBOX_PAGE_DEFAULT_LIMIT,
  type InternalNote,
  type NotePage,
} from '@spamkt/shared';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { useToast } from '@/components/ui/toast';
import { ApiError, INVALID_RESPONSE, unwrap, type ApiClient } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';

export const NOTE_KEYS = {
  notes: (id: string) => ['inbox', 'notes', id] as const,
} as const;

export type NotesData = InfiniteData<NotePage, string | undefined>;

// The generated schema marks `author` optional; the shared contract requires it. Keep the contract
// type for the rest of the web and fall back to an empty author name if the API ever omits it.
const readNotes = async (api: ApiClient, id: string, cursor?: string): Promise<NotePage> => {
  const page = await unwrap(
    api.GET('/conversations/{id}/notes', {
      params: {
        path: { id },
        query: { limit: INBOX_PAGE_DEFAULT_LIMIT, ...(cursor ? { cursor } : {}) },
      },
    }),
  );
  return {
    ...page,
    items: page.items.map((note) => ({
      ...note,
      author: note.author ?? { id: note.id, name: '' },
    })),
  };
};

/** Newest first, 30 a page; older pages through `nextCursor`. */
export function useNotes(id: string) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: NOTE_KEYS.notes(id),
    queryFn: ({ pageParam }) => readNotes(session.api(), id, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    staleTime: 10_000,
  });
}

/** Reads the newest page and merges it by id (the head's version wins), like refreshNewestMessages. */
export async function refreshNewestNotes(client: QueryClient, api: ApiClient, id: string) {
  const head = await readNotes(api, id);
  client.setQueryData<NotesData>(NOTE_KEYS.notes(id), (old) => {
    if (!old) return { pages: [head], pageParams: [undefined] };
    const byId = new Map<string, InternalNote>();
    for (const page of old.pages) for (const note of page.items) byId.set(note.id, note);
    const loaded = byId.size;
    for (const note of head.items) byId.set(note.id, note);
    const rows = [...byId.values()].sort((a, b) =>
      a.createdAt !== b.createdAt
        ? a.createdAt < b.createdAt
          ? 1
          : -1
        : a.id < b.id
          ? 1
          : a.id > b.id
            ? -1
            : 0,
    );
    const added = byId.size - loaded;
    let start = 0;
    const pages = old.pages.map((page, index) => {
      const size = page.items.length + (index === 0 ? added : 0);
      const items =
        index === old.pages.length - 1 ? rows.slice(start) : rows.slice(start, start + size);
      start += size;
      return { items, nextCursor: page.nextCursor };
    });
    return { pages, pageParams: old.pageParams };
  });
}

/** Soft delete within the window: the note stays as "Ghi chú đã xóa" (no body, no button). */
export function useDeleteNote(conversationId: string) {
  const client = useQueryClient();
  const session = useAuthSession();
  const { toast } = useToast();
  const t = useTranslations('inbox.note');
  return useMutation({
    mutationFn: async (noteId: string) => {
      const { response, error } = await session.api().DELETE('/conversations/{id}/notes/{noteId}', {
        params: { path: { id: conversationId, noteId } },
      });
      if (!response.ok) throw ApiError.fromResponse(response, error);
      return noteId;
    },
    onSuccess: (noteId) => {
      client.setQueryData<NotesData>(
        NOTE_KEYS.notes(conversationId),
        (old) =>
          old && {
            ...old,
            pages: old.pages.map((page) => ({
              ...page,
              items: page.items.map((n) =>
                n.id === noteId ? { ...n, deleted: true, body: null, canDelete: false } : n,
              ),
            })),
          },
      );
    },
    onError: (error) => {
      if (
        error instanceof ApiError &&
        error.status === 409 &&
        error.code === CHAT_NOTE_ERROR_CODES.NOTE_DELETE_EXPIRED
      ) {
        toast({ title: t('deleteExpired'), kind: 'error' });
        refreshNewestNotes(client, session.api(), conversationId).catch(() => undefined);
      } else {
        toast({ title: t('deleteError'), kind: 'error' });
      }
    },
  });
}

/**
 * S3-17f; US-INB-11; invariants 2, 6, 7: saves an internal note (never the message send route).
 * Success puts the note at the head of the cache (merged by id); a failure is thrown as the ApiError
 * for the composer, which keeps the text. The body is never logged or toasted.
 */
export function useCreateNote(conversationId: string) {
  const client = useQueryClient();
  const session = useAuthSession();
  return useMutation({
    mutationFn: async (input: { body: string; mentionUserIds: string[] }) => {
      const { data, response, error } = await session.api().POST('/conversations/{id}/notes', {
        params: { path: { id: conversationId } },
        body: input,
      });
      if (!response.ok) throw ApiError.fromResponse(response, error);
      if (data === undefined) throw ApiError.fromResponse(response, null, INVALID_RESPONSE);
      return data;
    },
    onSuccess: (saved) => {
      const note: InternalNote = { ...saved, author: saved.author ?? { id: saved.id, name: '' } };
      client.setQueryData<NotesData>(NOTE_KEYS.notes(conversationId), (old) => {
        if (!old) return { pages: [{ items: [note], nextCursor: null }], pageParams: [undefined] };
        const [head, ...rest] = old.pages;
        if (!head) return old;
        const items = [note, ...head.items.filter((n) => n.id !== note.id)];
        return { ...old, pages: [{ ...head, items }, ...rest] };
      });
    },
  });
}

/** Colleagues who can see the conversation, by name (the API's list only; the caller excluded). */
export function useMentionable(id: string, query: string, enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: ['inbox', 'mentionable', id, query] as const,
    queryFn: () =>
      unwrap(
        session.api().GET('/conversations/{id}/mentionable', {
          params: { path: { id }, ...(query ? { query: { q: query } } : {}) },
        }),
      ),
    enabled,
    staleTime: 30_000,
  });
}
