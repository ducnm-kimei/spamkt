// S3-06b; US-INB-10; permissions.md §2 (chat.assign), §7.1 items 2b, 6; erd.md decisions 11, 21.
// The assignee API contracts: strict, so no phone, email or customer field ever leaves; a staff
// member is named by id and full name only.
import { z } from 'zod';

export const ASSIGNEE_KINDS = ['sale', 'technician', 'doctor'] as const;
export type AssigneeKind = (typeof ASSIGNEE_KINDS)[number];

/** One assignee of the customer; mode `auto` = the first reply into the queue (S3-06a). */
export const assigneeSchema = z.strictObject({
  userId: z.uuid(),
  name: z.string().min(1),
  kind: z.enum(ASSIGNEE_KINDS),
  mode: z.enum(['auto', 'manual']),
  assignedAt: z.iso.datetime(),
});
export type Assignee = z.infer<typeof assigneeSchema>;
export const assigneeListSchema = z.strictObject({ items: z.array(assigneeSchema) });
export type AssigneeList = z.infer<typeof assigneeListSchema>;

export const addAssigneeBodySchema = z.strictObject({
  userId: z.uuid(),
  kind: z.enum(ASSIGNEE_KINDS),
});
export type AddAssigneeBody = z.infer<typeof addAssigneeBodySchema>;
/** The new assignee takes the kind of the one removed. */
export const transferAssigneeBodySchema = z.strictObject({ toUserId: z.uuid() });
export type TransferAssigneeBody = z.infer<typeof transferAssigneeBodySchema>;

export const CHAT_ASSIGN_ERROR_CODES = {
  /** Not active, no role at the conversation's branch, or would not see the conversation. */
  ASSIGNEE_NOT_ELIGIBLE: 'ASSIGNEE_NOT_ELIGIBLE',
  /** Already an assignee of the customer with another kind (the key has no kind). */
  ASSIGNEE_EXISTS: 'ASSIGNEE_EXISTS',
} as const;
