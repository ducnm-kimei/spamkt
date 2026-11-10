// S3-10c; US-CUS-03; permissions.md §5, §7.1 item 2h; brainstorm §3 items 8, 9, 11; CLAUDE.md
// invariants 1, 2, 3, 8. One withTenant per call; permissions re-read in it. The catalogue is read
// with customer.view and written with tenant.settings only; tags are attached/detached with
// customer.edit within the customer scope. Each change is audited in the same transaction with
// ids and codes only: a tag name, field label or option never reaches a log, audit row or error.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import type { z } from 'zod';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { scopedNotFound, verifiedScope } from '../rbac/scope-sql.js';
import { customerAccessOf } from './customer-scope.js';
import * as repo from './definitions.repository.js';

type Actor = { tenantId: string; userId: string };
type DefChange = 'created' | 'updated' | 'archived' | 'restored';
const CODES = shared.CUSTOMER_SETTINGS_ERROR_CODES;
const conflict = (code: shared.CustomerSettingsErrorCode) => new AppException(409, code);
const denied = () => new AppException(403, PERMISSION_DENIED);
const withContext = (context?: AuditContext) => (context === undefined ? {} : { context });
function parsed<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const result = schema.safeParse(raw ?? {});
  if (!result.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
  return result.data;
}
/** Maps a unique violation of `constraint` to 409 `code`; anything else is rethrown. */
const uniqueAs = (constraint: string, code: shared.CustomerSettingsErrorCode) => (e: unknown) => {
  throw repo.isUniqueViolation(e, constraint) ? conflict(code) : e;
};
const changeOf = (was: boolean, now: boolean): DefChange =>
  was === now ? 'updated' : now ? 'archived' : 'restored';
const sameList = (a: readonly string[] | null, b: readonly string[] | null) =>
  JSON.stringify(a) === JSON.stringify(b);

@Injectable()
export class DefinitionsService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  /** `need`: the permission checked (403) after the permissions are re-read in the transaction. */
  private inTenant<T>(
    actor: Actor,
    need: readonly shared.Permission[],
    fn: (tx: Tx, p: shared.EffectivePermissions) => Promise<T>,
  ) {
    return withTenant(actor.tenantId, async (tx) => {
      const loaded = await loadEffectivePermissions(tx, actor.userId);
      if (loaded === undefined)
        throw new AppException(401, shared.AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
      if (need.some((key) => shared.scopeOf(loaded.effective, key) === undefined)) throw denied();
      return fn(tx, loaded.effective);
    });
  }

  async listTags(actor: Actor): Promise<shared.CustomerTagDefList> {
    const items = await this.inTenant(actor, ['customer.view'], (tx) => repo.listTagDefs(tx));
    return shared.customerTagDefListSchema.parse({ items });
  }

  async listFields(actor: Actor): Promise<shared.CustomerFieldDefList> {
    const items = await this.inTenant(actor, ['customer.view'], (tx) => repo.listFieldDefs(tx));
    return shared.customerFieldDefListSchema.parse({ items });
  }

  /** Lock → limit (409) → insert (name taken: 409) → audit. */
  async createTag(actor: Actor, raw: unknown, c?: AuditContext): Promise<shared.CustomerTagDef> {
    const body = parsed(shared.createCustomerTagBodySchema, raw);
    const row = await this.inTenant(actor, ['tenant.settings'], async (tx) => {
      await repo.lockTenantCustomerTags(tx);
      if ((await repo.countTagDefs(tx)) >= shared.CUSTOMER_TAG_MAX)
        throw conflict(CODES.TAG_LIMIT_REACHED);
      const made = await repo.insertTagDef(tx, body);
      await this.tagAudit(tx, actor, made.id, 'created', c);
      return made;
    }).catch(uniqueAs(repo.TAG_NAME_KEY, CODES.TAG_NAME_TAKEN));
    return shared.customerTagDefSchema.parse(row);
  }

  /** 404 → update (name taken: 409) → audit; identical values change nothing. */
  async updateTag(
    actor: Actor,
    id: string,
    raw: unknown,
    c?: AuditContext,
  ): Promise<shared.CustomerTagDef> {
    const body = parsed(shared.updateCustomerTagBodySchema, raw);
    const row = await this.inTenant(actor, ['tenant.settings'], async (tx) => {
      const current = await repo.findTagDef(tx, id, 'update');
      if (current === undefined) throw scopedNotFound();
      const next = {
        name: body.name ?? current.name,
        color: body.color ?? current.color,
        archived: body.archived ?? current.archived,
      };
      if (
        next.name === current.name &&
        next.color === current.color &&
        next.archived === current.archived
      )
        return current;
      const updated = await repo.updateTagDef(tx, current.id, next);
      if (updated === undefined) throw scopedNotFound();
      await this.tagAudit(tx, actor, current.id, changeOf(current.archived, next.archived), c);
      return updated;
    }).catch(uniqueAs(repo.TAG_NAME_KEY, CODES.TAG_NAME_TAKEN));
    return shared.customerTagDefSchema.parse(row);
  }

  /** Lock → limit (409) → insert (key taken: 409) → audit. */
  async createField(actor: Actor, raw: unknown, c?: AuditContext) {
    const body = parsed(shared.createCustomerFieldBodySchema, raw);
    const row = await this.inTenant(actor, ['tenant.settings'], async (tx) => {
      await repo.lockTenantCustomerFields(tx);
      if ((await repo.countFieldDefs(tx)) >= shared.CUSTOMER_FIELD_MAX)
        throw conflict(CODES.FIELD_LIMIT_REACHED);
      const made = await repo.insertFieldDef(tx, {
        key: body.key,
        label: body.label,
        type: body.type,
        options: body.options ?? null,
        sortOrder: body.sortOrder ?? 0,
      });
      await this.fieldAudit(tx, actor, made, 'created', c);
      return made;
    }).catch(uniqueAs(repo.FIELD_KEY_KEY, CODES.FIELD_KEY_TAKEN));
    return shared.customerFieldDefSchema.parse(row);
  }

  /** 404 → options only for select (400) → stale version (409) → update → audit. */
  async updateField(
    actor: Actor,
    id: string,
    raw: unknown,
    c?: AuditContext,
  ): Promise<shared.CustomerFieldDef> {
    const body = parsed(shared.updateCustomerFieldBodySchema, raw);
    const row = await this.inTenant(actor, ['tenant.settings'], async (tx) => {
      const current = await repo.findFieldDef(tx, id);
      if (current === undefined) throw scopedNotFound();
      if (body.options !== undefined && current.type !== 'select')
        throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
      if (current.version !== body.version) throw conflict(CODES.VERSION_CONFLICT);
      const next = {
        label: body.label ?? current.label,
        options: body.options ?? current.options,
        sortOrder: body.sortOrder ?? current.sortOrder,
        archived: body.archived ?? current.archived,
      };
      if (
        next.label === current.label &&
        sameList(next.options, current.options) &&
        next.sortOrder === current.sortOrder &&
        next.archived === current.archived
      )
        return current;
      const updated = await repo.updateFieldDef(tx, current.id, body.version, next);
      if (updated === undefined) throw conflict(CODES.VERSION_CONFLICT);
      await this.fieldAudit(tx, actor, updated, changeOf(current.archived, next.archived), c);
      return updated;
    });
    return shared.customerFieldDefSchema.parse(row);
  }

  /** customer.edit and customer.view (403) → editable customer (404) → tag (404; archived:
   * 409 on attach only) → attach/detach → audit only when something changed. */
  async setTag(actor: Actor, id: string, tagId: string, on: boolean, c?: AuditContext) {
    await this.inTenant(actor, ['customer.edit', 'customer.view'], async (tx, p) => {
      const access = customerAccessOf(p, actor.userId);
      const edit = verifiedScope(shared.scopeOf(p, 'customer.edit')!);
      const customerId = await repo.findEditableCustomer(tx, access, edit, id);
      const tag = await repo.findTagDef(tx, tagId, on ? 'share' : undefined);
      if (tag === undefined) throw scopedNotFound();
      if (on && tag.archived) throw conflict(CODES.TAG_ARCHIVED);
      const changed = on
        ? await repo.attachTag(tx, customerId, tag.id, actor.userId)
        : await repo.detachTag(tx, customerId, tag.id);
      if (!changed) return;
      await this.audit.record(tx, {
        action: on ? 'customer.tag_added' : 'customer.tag_removed',
        actor: { kind: 'user', id: actor.userId },
        objectId: customerId,
        after: { tagId: tag.id },
        ...withContext(c),
      });
    });
  }

  private tagAudit(tx: Tx, actor: Actor, id: string, action: DefChange, c?: AuditContext) {
    return this.audit.record(tx, {
      action: 'customer_tag_def.changed',
      actor: { kind: 'user', id: actor.userId },
      objectId: id,
      after: { action },
      ...withContext(c),
    });
  }

  private fieldAudit(
    tx: Tx,
    actor: Actor,
    row: repo.FieldDefRow,
    action: DefChange,
    c?: AuditContext,
  ) {
    return this.audit.record(tx, {
      action: 'customer_field_def.changed',
      actor: { kind: 'user', id: actor.userId },
      objectId: row.id,
      after: { action, key: row.key, type: row.type },
      ...withContext(c),
    });
  }
}
