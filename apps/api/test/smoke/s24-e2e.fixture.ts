// DEV/TEST ONLY: synthetic prerequisites for the S24 customer-app E2E; never logs anything.
import { randomBytes, randomInt } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { portalSettingsBodySchema } from '@spamkt/shared';

type Obj = Record<string, unknown>;
export type S24Person = { userId: string; name: string; login: string; password: string };
type Login = { login: string; password: string };
type Request = (
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body?: unknown,
  status?: number,
) => Promise<Obj>;

export interface S24Context {
  tenantId: string;
  host: string;
  branchId: string;
  accountA1: string;
  accountA2: string;
  controlDir: string;
  owner: Login;
  other: { tenantId: string; host: string; owner: Login };
}

export interface S24Io {
  request: Request;
  requestB: Request;
  as: (
    person: Login,
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
  ) => Promise<{ status: number; body: unknown }>;
  staff: (assignment: { branchId: string; roleId: string }, name: string) => Promise<S24Person>;
  until: <T>(probe: () => Promise<T | string>, ms?: number) => Promise<T>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function writeAtomic(file: string, data: unknown) {
  writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o644 });
  renameSync(`${file}.tmp`, file);
}

export async function s24E2eFixture(ctx: S24Context, io: S24Io) {
  const list = (body: Obj) => (body.items as Obj[] | undefined) ?? [];
  const required = (value: unknown): string => {
    if (typeof value !== 'string' || !value) throw new Error('missing fixture prerequisite');
    return value;
  };
  const hex = (n = 3) => randomBytes(n).toString('hex');

  // 1. a manager and a sale at the branch.
  const roles = list(await io.request('GET', '/roles'));
  const roleOf = (key: string) => required(roles.find((r) => r.systemKey === key)?.id);
  const manager = await io.staff(
    { branchId: ctx.branchId, roleId: roleOf('manager') },
    `S24 manager ${hex()}`,
  );
  const sale = await io.staff(
    { branchId: ctx.branchId, roleId: roleOf('sale') },
    `S24 sale ${hex()}`,
  );

  // 2. the customer app on for A (sender = account 1) and for B (no sender).
  const enable = async (request: Request, sender?: string) => {
    const view = await request('GET', '/portal-settings');
    await request('PUT', '/portal-settings', {
      ...portalSettingsBodySchema.strip().parse(view.settings),
      enabled: true,
      ...(sender ? { senderChannelAccountId: sender } : {}),
      termsVersion: 'draft-1',
    });
  };
  await enable(io.request, ctx.accountA1);
  await enable(io.requestB);

  // 3. four distinct phones, five distinct uids; two numbers the fake SDK can look up, one profile.
  const phones = new Set<string>();
  const phone = () => {
    let p: string;
    do p = `0900${String(randomInt(0, 1_000_000)).padStart(6, '0')}`;
    while (phones.has(p));
    phones.add(p);
    return p;
  };
  const [p1, p2, p3, p4] = [phone(), phone(), phone(), phone()] as [string, string, string, string];
  const usedUids = new Set<string>();
  const uid = (): string => {
    // numeric Zalo id (the fake SDK schema requires /^[1-9]\d{0,30}$/), 19 digits starting with 7
    for (;;) {
      const v = `7${Array.from({ length: 18 }, () => randomInt(0, 10)).join('')}`;
      if (!usedUids.has(v)) {
        usedUids.add(v);
        return v;
      }
    }
  };
  const [uid1, uidA, uidB, uid3, uid4] = [uid(), uid(), uid(), uid(), uid()] as [
    string,
    string,
    string,
    string,
    string,
  ];
  const d1 = join(ctx.controlDir, ctx.accountA1);
  mkdirSync(d1, { recursive: true });
  const intl = (p: string) => `84${p.slice(1)}`;
  writeAtomic(join(d1, 'lookups.json'), {
    [intl(p1)]: { uid: uid1, globalId: `g-${uid1}` },
    [intl(p2)]: { uid: uidA, globalId: `g-${uidA}` },
  });
  writeAtomic(join(d1, 'profiles.json'), {
    [uid3]: { phoneNumber: intl(p3) },
  });

  // 4. one inbound message each from uid3 and uid4 until the conversation has a customer with a phone.
  // One Zalo profile lookup per account per 10 minutes, so customer 4's phone is entered by the
  // owner, as staff do at the counter.
  const inbound = async (from: string, staffPhone?: string) => {
    let added = false;
    const text = `s24 inbound ${hex()}`;
    const msgId = `8${Date.now()}${String(randomInt(0, 10_000)).padStart(4, '0')}`;
    writeAtomic(join(d1, `inbound-${msgId}.json`), { msgId, uid: from, text });
    return io.until(async () => {
      const found = list(await io.request('GET', '/conversations')).find(
        (c) =>
          c.channelAccountId === ctx.accountA1 &&
          typeof c.lastMessagePreview === 'string' &&
          c.lastMessagePreview.includes(text) &&
          typeof c.customerId === 'string',
      );
      if (!found) return 'conversation not there yet';
      const customerId = found.customerId as string;
      if (staffPhone && !added) {
        await io.request('POST', `/customers/${customerId}/phones`, { phone: staffPhone }, 201);
        added = true;
      }
      const portal = await io.request('GET', `/customers/${customerId}/portal`);
      const phoneCount = Array.isArray(portal.phones) ? portal.phones.length : -1;
      if (portal.state !== 'available' || phoneCount !== 1) return 'customer portal not ready';
      return { conversationId: required(found.id), customerId };
    });
  };
  const c3 = await inbound(uid3);
  const c4 = await inbound(uid4, p4);

  // 5. the sale sees customer 3 (assigned) and not customer 4.
  await io.request(
    'POST',
    `/conversations/${c3.conversationId}/assignees`,
    { userId: sale.userId, kind: 'sale' },
    201,
  );
  const seen = await io.as(sale, 'GET', `/customers/${c3.customerId}/portal`);
  const hidden = await io.as(sale, 'GET', `/customers/${c4.customerId}/portal`);
  if (seen.status !== 200 || hidden.status !== 404) throw new Error('sale scope');

  return {
    tenantId: ctx.tenantId,
    host: ctx.host,
    branchId: ctx.branchId,
    accountA1: ctx.accountA1,
    accountA2: ctx.accountA2,
    owner: { ...ctx.owner },
    manager,
    sale,
    p1: { phone: p1, uid: uid1 },
    p2: { phone: p2, uidA, uidB },
    p3: { phone: p3, uid: uid3, ...c3 },
    p4: { phone: p4, uid: uid4, ...c4 },
    other: ctx.other,
  };
}

/** Validates the handoff the runner passes on; throws `invalid S24 handoff` on any defect. */
export function parseS24Handoff(raw: unknown) {
  const bad = (): never => {
    throw new Error('invalid S24 handoff');
  };
  const obj = (v: unknown): Obj =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : bad();
  const str = (v: unknown): string => (typeof v === 'string' && v ? v : bad());
  const uuid = (v: unknown): string => (UUID.test(str(v)) ? (v as string) : bad());
  const host = (v: unknown): string => (/^[a-z0-9.-]+$/.test(str(v)) ? (v as string) : bad());
  const login = (v: unknown) => {
    const o = obj(v);
    return { login: str(o.login), password: str(o.password) };
  };
  const person = (v: unknown) => {
    const o = obj(v);
    return { ...login(o), userId: uuid(o.userId), name: str(o.name) };
  };
  const phone = (v: unknown): string => (/^0\d{9}$/.test(str(v)) ? (v as string) : bad());

  const h = obj(raw);
  const other = obj(h.other);
  const tenantId = uuid(h.tenantId);
  const hostName = host(h.host);
  const branchId = uuid(h.branchId);
  const accountA1 = uuid(h.accountA1);
  const accountA2 = uuid(h.accountA2);
  const otherHost = host(other.host);
  if (accountA1 === accountA2 || otherHost === hostName) bad();
  const otherTenant = uuid(other.tenantId);
  const p1 = obj(h.p1);
  const p2 = obj(h.p2);
  const p3 = obj(h.p3);
  const p4 = obj(h.p4);
  const phones = [p1, p2, p3, p4].map((p) => phone(p.phone));
  const uids = [p1.uid, p2.uidA, p2.uidB, p3.uid, p4.uid].map(str);
  if (new Set(phones).size !== 4 || new Set(uids).size !== 5) bad();
  return {
    tenantId,
    host: hostName,
    branchId,
    accountA1,
    accountA2,
    owner: login(h.owner),
    manager: person(h.manager),
    sale: person(h.sale),
    p1: { phone: phones[0] as string, uid: uids[0] as string },
    p2: { phone: phones[1] as string, uidA: uids[1] as string, uidB: uids[2] as string },
    p3: {
      phone: phones[2] as string,
      uid: uids[3] as string,
      conversationId: uuid(p3.conversationId),
      customerId: uuid(p3.customerId),
    },
    p4: {
      phone: phones[3] as string,
      uid: uids[4] as string,
      conversationId: uuid(p4.conversationId),
      customerId: uuid(p4.customerId),
    },
    other: { tenantId: otherTenant, host: otherHost, owner: login(other.owner) },
  };
}
