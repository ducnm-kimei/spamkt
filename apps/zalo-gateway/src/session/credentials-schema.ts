// zca-js login credentials as a schema only: the IPC contract (ipc.ts) and the development file
// store (credentials.ts) both validate with it, and importing it never pulls filesystem storage
// (node:fs) into the IPC. Opaque outside the session child; never logged (invariant 7).
import { z } from 'zod';

export const credentialsSchema = z.strictObject({
  imei: z.string().min(1).max(512),
  userAgent: z.string().min(1).max(1024),
  cookie: z.union([z.array(z.json()), z.record(z.string(), z.json())]),
  language: z.string().max(16).optional(),
});
export type ZaloCredentials = z.infer<typeof credentialsSchema>;
