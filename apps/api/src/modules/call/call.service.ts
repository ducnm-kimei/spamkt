// S36-02b: calls between a customer and a branch (docs/plan/in-app-calling-spec.md; Q-108, Q-110,
// Q-112). Staff reach the calls of the branches their call.answer covers, re-read in every
// transaction; placing one from the inbox also needs chat.send on that thread. A customer only
// reaches their own calls. TURN credentials wait on the network, so never inside a transaction.
// S36-05b: an inbound call enters its branch's queue and rings while someone there is on duty and
// free; every write goes through change(), which also moves the queues.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  CALL_ERROR_CODES,
  CALL_QUEUE_MAX,
  type CallDuty,
  callDutyBodySchema,
  type CallErrorCode,
  type CustomerCall,
  type CustomerCallSession,
  type EffectivePermissions,
  placeCallBodySchema,
  scopeOf,
  type StaffCall,
  type StaffCallList,
  type StaffCallSession,
  type StartedCall,
  startCallBodySchema,
} from '@spamkt/shared';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { queueReachOf } from '../chat/conversation-scope.js';
import type { CustomerPrincipal } from '../portal/auth/customer-session.guard.js';
import { portalState, requirePortalAvailable } from '../portal/portal-gate.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { scopedNotFound, verifiedScope } from '../rbac/scope-sql.js';
import { CallMedia } from './call-media.js';
import * as repo from './call.repository.js';

const CALLS_PER_5_MINUTES = 5;
const badRequest = () => new AppException(400, API_ERROR_CODES.BAD_REQUEST);
const conflict = (code: CallErrorCode) => new AppException(409, code);

/** The row, or the one 404 for missing, out of scope and foreign. */
function found<T>(row: T | undefined): T {
  if (row === undefined) throw scopedNotFound();
  return row;
}

export interface StaffActor {
  readonly tenantId: string;
  readonly userId: string;
}

@Injectable()
export class CallService {
  constructor(@Inject(CallMedia) private readonly media: CallMedia) {}

  /** What the staff app polls. It only reads: the job and the customers' polls move the queue. */
  async list(actor: StaffActor): Promise<StaffCallList> {
    return this.staff(actor, async (tx, effective, userId) => ({
      enabled: this.media.enabled,
      calls: await repo.listStaffCalls(tx, effective, userId),
      onDutyUntil: await repo.dutyUntil(tx, userId),
      waiting: await repo.waitingInScope(tx, effective, userId),
      callbacks: await repo.pendingCallbacks(tx, effective, userId),
    }));
  }

  /** The caller's own duty. The queue moves with it: a waiting call may ring them at once, or the
   * one ringing for them alone waits again. Switching off works even without configuration. */
  async setDuty(actor: StaffActor, rawBody: unknown): Promise<CallDuty> {
    const body = callDutyBodySchema.safeParse(rawBody);
    if (!body.success) throw badRequest();
    const { onDuty } = body.data;
    return this.staff(actor, async (tx, _effective, userId) => {
      if (onDuty) this.media.requireConfigured();
      await this.change(tx, () => repo.setDuty(tx, actor.tenantId, userId, onDuty));
      return { onDutyUntil: await repo.dutyUntil(tx, userId) };
    });
  }

  /** The staff member calls the customer of a 1-1 thread they may write in. */
  async place(actor: StaffActor, rawBody: unknown): Promise<StaffCallSession> {
    const body = placeCallBodySchema.safeParse(rawBody);
    if (!body.success) throw badRequest();
    const call = await this.staff(actor, async (tx, effective, userId) => {
      const send = scopeOf(effective, 'chat.send');
      if (send === undefined) throw new AppException(403, PERMISSION_DENIED);
      const access = { userId, send: verifiedScope(send), queueReach: queueReachOf(effective) };
      const target = found(
        await repo.outboundTarget(
          tx,
          access,
          scopeOf(effective, 'call.answer'),
          body.data.conversationId,
        ),
      );
      this.media.requireConfigured();
      return this.change(tx, () => this.ring(tx, actor.tenantId, effective, userId, target));
    });
    return this.joinPlaced(actor, call.id);
  }

  /** Calls back the customer of a pending callback, at its own branch. It stays pending until they
   * answer; the target is read under the lock, so a callback settled meanwhile rings nobody. */
  async callBack(actor: StaffActor, id: string): Promise<StaffCallSession> {
    const call = await this.staff(actor, (tx, effective, userId) =>
      this.change(tx, async () => {
        const target = found(await repo.callbackTarget(tx, effective, userId, id));
        this.media.requireConfigured();
        return this.ring(tx, actor.tenantId, effective, userId, target);
      }),
    );
    return this.joinPlaced(actor, call.id);
  }

  /** Settles a callback without a call in the app (idempotent). */
  async settle(actor: StaffActor, id: string): Promise<void> {
    await this.staff(actor, async (tx, effective, userId) => {
      const call = found(await repo.findStaffCall(tx, effective, userId, id));
      if (call.status !== 'callback') throw scopedNotFound();
      await this.change(tx, () => repo.settleCallback(tx, call.id, userId));
    });
  }

  /** Answer an inbound call (the first staff member wins), or rejoin the one they are on. Not being
   * on duty does not refuse it: duty may end during a ring. */
  async accept(actor: StaffActor, id: string): Promise<StaffCallSession> {
    /** True when the caller is already on this call; refuses one they cannot answer. */
    const rejoins = async (tx: Tx, call: StaffCall, userId: string): Promise<boolean> => {
      if (call.status === 'active' && call.staffUserId === userId) return true;
      if (call.status !== 'ringing' || call.direction !== 'inbound') {
        throw conflict(CALL_ERROR_CODES.CALL_NOT_RINGING);
      }
      if (await repo.isBusy(tx, userId, call.id)) throw conflict(CALL_ERROR_CODES.CALL_STAFF_BUSY);
      return false;
    };
    await this.staff(actor, async (tx, effective, userId) => {
      const call = found(await repo.findStaffCall(tx, effective, userId, id));
      this.media.requireConfigured();
      await rejoins(tx, call, userId);
    });
    // Before answering: without TURN credentials the call keeps ringing for someone else.
    const iceServers = await this.media.iceServers();
    const call = await this.staff(actor, (tx, effective, userId) =>
      this.change(tx, async () => {
        const current = found(await repo.findStaffCall(tx, effective, userId, id));
        if (await rejoins(tx, current, userId)) return current;
        if (!(await repo.answer(tx, current.id, userId))) {
          throw conflict(CALL_ERROR_CODES.CALL_NOT_RINGING);
        }
        return found(await repo.findStaffCall(tx, effective, userId, id));
      }),
    );
    const token = await this.media.token(actor.tenantId.toLowerCase(), call.id, 'staff');
    return { call, join: { token, iceServers } };
  }

  /** Hang up a call the caller placed or answered (idempotent). */
  async end(actor: StaffActor, id: string): Promise<void> {
    await this.staff(actor, async (tx, effective, userId) => {
      const call = found(await repo.findStaffCall(tx, effective, userId, id));
      if (call.staffUserId !== userId) throw scopedNotFound();
      await this.change(tx, () => repo.close(tx, call.id, 'cancelled'));
    });
  }

  /** The customer's open call. Their polls also move the queue, in case the timeout job is lost. */
  async current(principal: CustomerPrincipal): Promise<{ call: CustomerCall | null }> {
    const call = await this.customer(principal, (tx) =>
      this.settled(tx, () => repo.customerOpenCall(tx, principal.customerId)),
    );
    return { call: call ?? null };
  }

  /** One own call, also after it closed; its time is over here even before the job ran. */
  async get(principal: CustomerPrincipal, id: string): Promise<CustomerCall> {
    return this.customer(principal, async (tx) =>
      found(await this.settled(tx, () => repo.findCustomerCall(tx, principal.customerId, id))),
    );
  }

  /** The customer calls the branch they picked; every call they left open is closed first. They wait
   * in the branch's queue (and ring at once when someone is free); a full queue gives a callback. */
  async start(principal: CustomerPrincipal, rawBody: unknown): Promise<StartedCall> {
    const body = startCallBodySchema.safeParse(rawBody);
    if (!body.success) throw badRequest();
    const call = await this.customer(principal, async (tx) => {
      const { tenantId, customerId } = principal;
      const { branchId } = body.data;
      if (!(await repo.isActiveBranch(tx, branchId))) throw scopedNotFound();
      this.media.requireConfigured();
      const id = await this.change(tx, async () => {
        await repo.expireCustomerCalls(tx, customerId);
        for (const open of await repo.customerOpenCalls(tx, customerId)) {
          await this.closeForCustomer(tx, open);
        }
        if ((await repo.recentInboundCount(tx, customerId)) >= CALLS_PER_5_MINUTES) {
          throw new AppException(429, CALL_ERROR_CODES.CALL_RATE_LIMITED);
        }
        await repo.promoteCalls(tx); // the call just closed may have freed a place in the queue
        const full = (await repo.waitingCount(tx, branchId)) >= CALL_QUEUE_MAX;
        return repo.insertCall(tx, {
          tenantId,
          customerId,
          branchId,
          direction: 'inbound',
          status: full ? 'callback' : 'waiting',
          staffUserId: null,
        });
      });
      return found(await repo.findCustomerCall(tx, customerId, id));
    });
    if (call.status === 'callback') return { call, join: null };
    return this.joinNew(principal.tenantId, call.id, 'customer', () =>
      this.customer(principal, async (tx) =>
        found(await repo.findCustomerCall(tx, principal.customerId, call.id)),
      ),
    );
  }

  /** The customer answers a call from the spa, or rejoins the call they are on. */
  async customerAccept(principal: CustomerPrincipal, id: string): Promise<CustomerCallSession> {
    const { customerId } = principal;
    await this.customer(principal, async (tx) => {
      const call = found(await repo.findCustomerCall(tx, customerId, id));
      this.media.requireConfigured();
      const canAnswer = call.status === 'ringing' && call.direction === 'outbound';
      if (!canAnswer && call.status !== 'active') {
        throw conflict(CALL_ERROR_CODES.CALL_NOT_RINGING);
      }
    });
    const iceServers = await this.media.iceServers();
    const call = await this.customer(principal, (tx) =>
      this.change(tx, async () => {
        const current = found(await repo.findCustomerCall(tx, customerId, id));
        // No-op when it no longer rings; the row then tells a rejoin (or double click) from a loss.
        await repo.answer(tx, current.id, null);
        const latest = found(await repo.findCustomerCall(tx, customerId, id));
        if (latest.status !== 'active') throw conflict(CALL_ERROR_CODES.CALL_NOT_RINGING);
        return latest;
      }),
    );
    const token = await this.media.token(principal.tenantId.toLowerCase(), call.id, 'customer');
    return { call, join: { token, iceServers } };
  }

  /** The customer hangs up or declines one of their own calls (idempotent). */
  async customerEnd(principal: CustomerPrincipal, id: string): Promise<void> {
    await this.customer(principal, async (tx) => {
      const call = found(await repo.findCustomerCall(tx, principal.customerId, id));
      await this.change(tx, () => this.closeForCustomer(tx, call));
    });
  }

  /**
   * The only way a request writes calls: one transaction at a time in the tenant, on a state brought
   * up to now, and the queues move with it. Nothing is written before it and `fn` never waits on the
   * network.
   */
  private async change<T>(tx: Tx, fn: () => Promise<T>): Promise<T> {
    await repo.lockCalls(tx);
    await repo.expireCalls(tx);
    const result = await fn();
    await repo.promoteCalls(tx);
    return result;
  }

  /** A new outbound call that rings the customer, inside change(); 409 when either side is on a call
   * or the customer cannot be reached in the app. */
  private async ring(
    tx: Tx,
    tenantId: string,
    effective: EffectivePermissions,
    userId: string,
    { customerId, branchId }: { customerId: string; branchId: string },
  ): Promise<StaffCall> {
    if (await repo.isBusy(tx, userId)) throw conflict(CALL_ERROR_CODES.CALL_STAFF_BUSY);
    if (
      !(await repo.hasCustomerAccount(tx, customerId)) ||
      (await portalState(tx)) !== 'available'
    ) {
      throw conflict(CALL_ERROR_CODES.CALL_CUSTOMER_UNREACHABLE);
    }
    await repo.expireCustomerCalls(tx, customerId);
    if ((await repo.customerOpenCall(tx, customerId)) !== undefined) {
      throw conflict(CALL_ERROR_CODES.CALL_BUSY);
    }
    const id = await repo.insertCall(tx, {
      tenantId,
      customerId,
      branchId,
      direction: 'outbound',
      status: 'ringing',
      staffUserId: userId,
    });
    return found(await repo.findStaffCall(tx, effective, userId, id));
  }

  /** What `read` finds; a call that waits or rings is brought up to now first. */
  private async settled(
    tx: Tx,
    read: () => Promise<CustomerCall | undefined>,
  ): Promise<CustomerCall | undefined> {
    const call = await read();
    if (call?.status !== 'waiting' && call?.status !== 'ringing') return call;
    await this.change(tx, async () => undefined);
    return read();
  }

  private closeForCustomer(tx: Tx, call: CustomerCall): Promise<void> {
    return repo.close(tx, call.id, call.direction === 'outbound' ? 'rejected' : 'cancelled');
  }

  /** `fn` with the permissions stored now: 401 for an unknown user, 403 without call.answer. */
  private staff<T>(
    actor: StaffActor,
    fn: (tx: Tx, effective: EffectivePermissions, userId: string) => Promise<T>,
  ): Promise<T> {
    const userId = actor.userId.toLowerCase(); // compared with ids read from the database
    return withTenant(actor.tenantId, async (tx) => {
      const loaded = await loadEffectivePermissions(tx, userId);
      if (loaded === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
      if (scopeOf(loaded.effective, 'call.answer') === undefined) {
        throw new AppException(403, PERMISSION_DENIED);
      }
      return fn(tx, loaded.effective, userId);
    });
  }

  private customer<T>(principal: CustomerPrincipal, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(principal.tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      return fn(tx);
    });
  }

  /** joinNew for the call the staff member just placed. */
  private joinPlaced(actor: StaffActor, callId: string): Promise<StaffCallSession> {
    return this.joinNew(actor.tenantId, callId, 'staff', () =>
      this.staff(actor, async (tx, effective, userId) =>
        found(await repo.findStaffCall(tx, effective, userId, callId)),
      ),
    );
  }

  /**
   * Credentials for a call just created (after its commit); without them the call is cancelled. The
   * wait is long enough for the other side to answer or close it, so `reread` decides what is
   * returned: a closed call never gives a token.
   */
  private async joinNew<T extends CustomerCall>(
    tenantId: string,
    callId: string,
    side: 'staff' | 'customer',
    reread: () => Promise<T>,
  ) {
    try {
      const iceServers = await this.media.iceServers();
      const call = await reread();
      if (call.status !== 'waiting' && call.status !== 'ringing' && call.status !== 'active') {
        throw conflict(CALL_ERROR_CODES.CALL_NOT_RINGING);
      }
      // Both sides must name the same room, so the tenant id is lowercase too.
      const token = await this.media.token(tenantId.toLowerCase(), callId, side);
      return { call, join: { token, iceServers } };
    } catch (error) {
      // No-op for a call that is already closed.
      await withTenant(tenantId, (tx) =>
        this.change(tx, () => repo.close(tx, callId, 'cancelled')),
      );
      throw error;
    }
  }
}
