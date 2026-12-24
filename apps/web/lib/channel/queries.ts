'use client';
// Data of the Kênh Zalo screens (S2-16; brainstorm D5, D7). The API is the source of truth: it
// scopes every list (invariant 2), and a realtime event only says "reload" (S2-15 D7, D9). The
// health board reloads on `channel.health_changed`, on every socket connect / `realtime.resync`
// and every 5 minutes (a "disconnected for 5 minutes" crossing has no event: OWNER-REPORT S2-15c).
// Without channel.connect only /channel-accounts/health is called; a holder of channel.connect (the
// owner, or since S15-03c a Quản lý at `branch` scope) also reads /branches, /channel-accounts and
// /channel-accounts/branch-links, so an account shows under every branch of its branch list.
// The QR image lives only in its query: never cached after the dialog closes (gcTime 0 plus
// removeQueries in the dialogs), never logged, never copied into component state.
import {
  BRANCH_LIST_MAX_LIMIT,
  CHANNEL_ACCOUNT_LIST_MAX_LIMIT,
  CHANNEL_HEALTH_LIST_MAX_LIMIT,
  channelAccountQrSchema,
  REALTIME_EVENTS,
  type ChannelAccountQr,
} from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ApiError, INVALID_RESPONSE, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { serverOffsetMs } from '@/lib/auth/server-clock';
import { useRealtimeEvent, useRealtimeSync } from '@/lib/realtime/realtime-provider';

export type ChannelAccount = components['schemas']['ChannelAccountDto'];
export type ChannelHealthRow = components['schemas']['ChannelHealthItemDto'];
export type ChannelBranchLinks = components['schemas']['ChannelAccountBranchLinksDto'];

export const CHANNEL_KEYS = {
  all: ['channel'],
  health: ['channel', 'health'],
  accounts: ['channel', 'accounts'],
  branches: ['channel', 'branches'],
  branchLinks: ['channel', 'branch-links'],
} as const;
export const channelQrKey = (id: string) => ['channel', 'qr', id] as const;

/** Hard bound on the pages read for one list (a tenant has a handful of branches). */
const MAX_PAGES = 10;
const HEALTH_RELOAD_MS = 300_000;
const QR_POLL_MS = 2_000;
/** Reasons that end a QR wait: the gateway stops until the owner asks for a new code. */
const QR_FINAL_REASONS: readonly (string | null)[] = [
  'qr_expired',
  'qr_declined',
  'account_mismatch',
];

/**
 * States the gateway does not leave by itself while the dialog waits: polling stops. Not
 * `disconnected`: every rescan passes through it while the gateway makes the new code.
 */
const QR_IDLE_STATES: readonly string[] = ['connected', 'blocked', 'taken_over'];

interface Page {
  items: unknown[];
  nextCursor: string | null;
}

/** Every page of a cursor list, following `nextCursor` at most MAX_PAGES times. */
async function readPages<P extends Page>(
  read: (cursor: string | undefined) => Promise<P>,
): Promise<{ first: P; items: P['items'][number][] }> {
  const first = await read(undefined);
  const items: P['items'][number][] = [...first.items];
  let cursor = first.nextCursor;
  for (let page = 1; page < MAX_PAGES && cursor !== null; page += 1) {
    const next = await read(cursor);
    items.push(...next.items);
    cursor = next.nextCursor;
  }
  return { first, items };
}

const withCursor = (cursor: string | undefined) => (cursor ? { cursor } : {});

export function useChannelHealth() {
  const session = useAuthSession();
  return useQuery({
    queryKey: CHANNEL_KEYS.health,
    queryFn: async () => {
      const { first, items } = await readPages((cursor) =>
        unwrap(
          session.api().GET('/channel-accounts/health', {
            params: { query: { limit: CHANNEL_HEALTH_LIST_MAX_LIMIT, ...withCursor(cursor) } },
          }),
        ),
      );
      return { items, asOf: first.asOf };
    },
    refetchInterval: HEALTH_RELOAD_MS,
    staleTime: 10_000,
  });
}

export function useChannelBranches(enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: CHANNEL_KEYS.branches,
    queryFn: async () =>
      (
        await readPages((cursor) =>
          unwrap(
            session.api().GET('/branches', {
              params: {
                query: { status: 'active', limit: BRANCH_LIST_MAX_LIMIT, ...withCursor(cursor) },
              },
            }),
          ),
        )
      ).items.map((branch) => ({ id: branch.id, name: branch.name })),
    enabled,
    staleTime: 10_000,
  });
}

export function useChannelAccounts(enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: CHANNEL_KEYS.accounts,
    queryFn: async () =>
      (
        await readPages((cursor) =>
          unwrap(
            session.api().GET('/channel-accounts', {
              params: { query: { limit: CHANNEL_ACCOUNT_LIST_MAX_LIMIT, ...withCursor(cursor) } },
            }),
          ),
        )
      ).items,
    enabled,
    staleTime: 10_000,
  });
}

/** S15-03c: the branch list of every active account in the caller's channel.connect scope. */
export function useChannelBranchLinks(enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: CHANNEL_KEYS.branchLinks,
    queryFn: async () =>
      (
        await readPages((cursor) =>
          unwrap(
            session.api().GET('/channel-accounts/branch-links', {
              params: { query: { limit: CHANNEL_ACCOUNT_LIST_MAX_LIMIT, ...withCursor(cursor) } },
            }),
          ),
        )
      ).items,
    enabled,
    staleTime: 10_000,
  });
}

/**
 * The branches, active accounts and their branch lists of a channel.connect holder; nothing is
 * requested unless `enabled`.
 */
export function useOwnerChannelData(enabled: boolean) {
  return {
    branches: useChannelBranches(enabled),
    accounts: useChannelAccounts(enabled),
    links: useChannelBranchLinks(enabled),
  };
}

// The page, the alert bar and an open QR panel all listen: one event (or connect) is one reload,
// coalesced per query client until the listeners of that event have all run.
const reloading = new WeakSet<QueryClient>();
function reloadChannelViews(client: QueryClient): void {
  if (reloading.has(client)) return;
  reloading.add(client);
  queueMicrotask(() => {
    reloading.delete(client);
    void client.invalidateQueries({ queryKey: CHANNEL_KEYS.all });
  });
}

/** Reloads every channel query on `channel.health_changed`, a reconnect or `realtime.resync`. */
export function useChannelRealtime(): void {
  const client = useQueryClient();
  useRealtimeSync([REALTIME_EVENTS.channelHealthChanged], () => reloadChannelViews(client));
}

export type ChannelQr = ChannelAccountQr & { offsetMs: number };

/**
 * The account's current QR, polled every 2 s while `enabled` (no event announces a new code) until
 * it is connected, the wait has ended or the account is in a state no code can fix (blocked,
 * taken_over). `polling` overrides that: `keep` while a new code is awaited (the API
 * answers the old state until the gateway acts on a rescan), `stop` after repeated failures (the
 * panel offers a reload instead of asking forever). `offsetMs` (server minus
 * device clock, from the `Date` header) measures `expiresAt` on the server's clock. A state change
 * of this account reloads the channel views (the QR among them) at once.
 */
export function useChannelQr(
  id: string | null,
  enabled: boolean,
  polling: 'auto' | 'keep' | 'stop' = 'auto',
) {
  const session = useAuthSession();
  const client = useQueryClient();
  const accountId = id ?? '';
  useRealtimeEvent(REALTIME_EVENTS.channelHealthChanged, (payload) => {
    if (id !== null && payload.channelAccountId === id) reloadChannelViews(client);
  });
  // A user with chat.view gets this one too: the same reload, polling stays the fallback.
  useRealtimeEvent(REALTIME_EVENTS.channelStatusChanged, (payload) => {
    if (id !== null && payload.channelAccountId === id) reloadChannelViews(client);
  });
  return useQuery({
    queryKey: channelQrKey(accountId),
    queryFn: async (): Promise<ChannelQr> => {
      const { data, error, response } = await session
        .api()
        .GET('/channel-accounts/{id}/qr', { params: { path: { id: accountId } } });
      if (!response.ok) throw ApiError.fromResponse(response, error);
      const parsed = channelAccountQrSchema.safeParse(data);
      if (!parsed.success) throw ApiError.fromResponse(response, null, INVALID_RESPONSE);
      return { ...parsed.data, offsetMs: serverOffsetMs(response) };
    },
    enabled: enabled && id !== null,
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!enabled || polling === 'stop') return false;
      if (polling === 'keep') return QR_POLL_MS;
      if (data && QR_IDLE_STATES.includes(data.sessionState)) return false;
      return data && QR_FINAL_REASONS.includes(data.statusReason) ? false : QR_POLL_MS;
    },
  });
}

/**
 * POST /channel-accounts/{id}/rescan; `confirm` only when cutting a live session. It only queues a
 * command for the gateway: the account it returns still has the old state. Settled either way
 * (also after the dialog closed), the channel views reload.
 */
export function useRescan(accountId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (confirm: boolean) =>
      unwrap(
        session.api().POST('/channel-accounts/{id}/rescan', {
          params: { path: { id: accountId } },
          body: confirm ? { confirm: true } : {},
        }),
      ),
    onSettled: () => void client.invalidateQueries({ queryKey: CHANNEL_KEYS.all }),
  });
}

/**
 * "Đồng bộ tin nhắn": asks the gateway to pull the phone's recent chats (14 days). The answer is the
 * account unchanged; the owner confirms on the phone and the chats arrive in the inbox on their own.
 */
export function useSyncMessages(accountId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: () =>
      unwrap(
        session.api().POST('/channel-accounts/{id}/sync-messages', {
          params: { path: { id: accountId } },
        }),
      ),
    onSettled: () => void client.invalidateQueries({ queryKey: CHANNEL_KEYS.all }),
  });
}

/** S15-11a: replace the active Zalo accounts that serve one branch, and the branch's default. */
export function useUpdateBranchLinks() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (v: {
      branchId: string;
      channelAccountIds: string[];
      defaultChannelAccountId: string | null;
    }) =>
      unwrap(
        session.api().PUT('/channel-accounts/branch-links/{id}', {
          params: { path: { id: v.branchId } },
          body: {
            channelAccountIds: v.channelAccountIds,
            defaultChannelAccountId: v.defaultChannelAccountId,
          },
        }),
      ),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: CHANNEL_KEYS.branchLinks });
      void client.invalidateQueries({ queryKey: CHANNEL_KEYS.accounts });
    },
  });
}
