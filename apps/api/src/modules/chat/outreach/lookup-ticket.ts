// S34-02a; CLAUDE.md invariants 1, 2, 5, 7. What a staff phone lookup found on Zalo, kept on the
// server between "look up" and "confirm". The client holds only a random code: Redis stores the
// SHA-256 of that code as the key and the ticket sealed under a key derived from the code, so a
// dump of Redis reveals no phone, uid, globalId, name or code. A ticket belongs to one user of one
// tenant; anyone else gets `missing`, also for an expired one. Never log a code or a ticket: errors
// here carry no input. Redis failures are thrown to the caller.
import { createHash, hkdfSync, randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { open, seal } from '../../../platform/crypto/envelope.js';

/** How long a ticket may be confirmed. */
export const LOOKUP_TICKET_LIFE_MS = 10 * 60_000;
/** Redis keeps it longer, so its owner is told "expired" instead of "missing". */
export const LOOKUP_TICKET_TTL_S = 20 * 60;
export const LOOKUP_MISS_TTL_S = 10 * 60;

type TicketRedis = Pick<Redis, 'get' | 'set'>;

export interface LookupTicket {
  readonly tenantId: string;
  readonly userId: string;
  readonly channelAccountId: string;
  /** Null when the phone was typed instead of taken from a profile. */
  readonly customerId: string | null;
  readonly phone: string;
  readonly uid: string;
  readonly globalId: string | null;
  readonly displayName: string | null;
  /** Epoch milliseconds. */
  readonly expiresAt: number;
}

export type LookupTicketRead =
  | { readonly kind: 'ok'; readonly ticket: LookupTicket }
  | { readonly kind: 'missing' }
  | { readonly kind: 'expired' };

const CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const KEY_CONTEXT = 'zalo-lookup-ticket';
const MISSING = { kind: 'missing' } as const;

const lowerUuid = z.uuid().transform((id) => id.toLowerCase());
const ticketSchema = z.strictObject({
  tenantId: lowerUuid,
  userId: lowerUuid,
  channelAccountId: lowerUuid,
  customerId: lowerUuid.nullable(),
  phone: z.string().min(1),
  uid: z.string().min(1),
  globalId: z.string().min(1).nullable(),
  displayName: z.string().nullable(),
  expiresAt: z.int(),
});

const ticketId = (code: string) => createHash('sha256').update(code, 'utf8').digest('hex');
const ticketKey = (tenantId: string, id: string) =>
  `zalo:lookup:ticket:${tenantId.toLowerCase()}:${id}`;
const sealContext = (tenantId: string, id: string) => ({
  purpose: 'data' as const,
  tenantId,
  binding: `zalo_lookup.ticket:${id}`,
});

/** Runs `fn` with the sealing key of a code, then wipes the key. */
function withCodeKey<T>(code: string, fn: (key: Buffer) => T): T {
  const secret = Buffer.from(code, 'base64url');
  const key = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), KEY_CONTEXT, 32));
  secret.fill(0);
  try {
    return fn(key);
  } finally {
    key.fill(0);
  }
}

/** Stores the ticket and returns its code (43 characters), the only way to read it back. */
export async function putLookupTicket(redis: TicketRedis, ticket: LookupTicket): Promise<string> {
  const parsed = ticketSchema.safeParse(ticket);
  if (!parsed.success) throw new TypeError('the lookup ticket is invalid');
  const { tenantId } = parsed.data;
  const code = randomBytes(32).toString('base64url');
  const id = ticketId(code);
  const plaintext = Buffer.from(JSON.stringify(parsed.data), 'utf8');
  const sealed = withCodeKey(code, (key) =>
    seal(key, { ...sealContext(tenantId, id), keyVersion: 1 }, plaintext),
  );
  plaintext.fill(0);
  await redis.set(ticketKey(tenantId, id), sealed.toString('base64'), 'EX', LOOKUP_TICKET_TTL_S);
  return code;
}

/** The stored ticket, or null for anything that does not open or does not fit the schema. */
function openTicket(tenantId: string, code: string, id: string, value: string) {
  try {
    const plaintext = withCodeKey(code, (key) =>
      open(key, sealContext(tenantId, id), Buffer.from(value, 'base64')),
    );
    const json: unknown = JSON.parse(plaintext.toString('utf8'));
    plaintext.fill(0);
    return ticketSchema.safeParse(json).data ?? null;
  } catch {
    return null;
  }
}

export async function readLookupTicket(
  redis: TicketRedis,
  owner: { readonly tenantId: string; readonly userId: string },
  code: string,
  now = Date.now(),
): Promise<LookupTicketRead> {
  if (!CODE_PATTERN.test(code)) return MISSING;
  const id = ticketId(code);
  const value = await redis.get(ticketKey(owner.tenantId, id));
  if (value === null) return MISSING;
  const ticket = openTicket(owner.tenantId, code, id, value);
  // The owner is checked before the expiry: another user never learns that the code existed.
  if (
    !ticket ||
    ticket.tenantId !== owner.tenantId.toLowerCase() ||
    ticket.userId !== owner.userId.toLowerCase()
  ) {
    return MISSING;
  }
  return now >= ticket.expiresAt ? { kind: 'expired' } : { kind: 'ok', ticket };
}

export type LookupMiss = 'not_found' | 'blocked';
export interface LookupMissKey {
  readonly tenantId: string;
  readonly channelAccountId: string;
  /** Blind index of the phone, never the phone. */
  readonly bidx: Buffer;
}

const missKey = ({ tenantId, channelAccountId, bidx }: LookupMissKey) =>
  `zalo:lookup:miss:${tenantId.toLowerCase()}:${channelAccountId.toLowerCase()}:${bidx.toString('hex')}`;

/** Remembers a fruitless lookup, so asking again soon does not spend the account's quota. */
export async function rememberLookupMiss(
  redis: TicketRedis,
  key: LookupMissKey,
  status: LookupMiss,
): Promise<void> {
  await redis.set(missKey(key), status, 'EX', LOOKUP_MISS_TTL_S);
}

export async function readLookupMiss(
  redis: TicketRedis,
  key: LookupMissKey,
): Promise<LookupMiss | null> {
  const value = await redis.get(missKey(key));
  return value === 'not_found' || value === 'blocked' ? value : null;
}
