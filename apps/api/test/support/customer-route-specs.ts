// S3-20c: the customer route table of the customer permission matrix
// (rbac/customer-permission-matrix.test.ts), shared with S3-20d (write routes). Each entry names
// what the route does (`check`) and the documents give the permission of each check
// (permissions.md §2, §7.1 item 2h; US-CUS-02/04/07/09); the expected outcome of a call comes from
// the independent model support/customer-access.ts, never from production code. Read routes only
// in this table (GET, plus the three POSTs that change no business data); the write routes
// (S3-20d) are in the matrix file, and isCustomerRoute / missingCustomerRoutes below cover both.

export type CustomerTarget = 'list' | 'customer' | 'none';
export type CustomerCheck =
  | 'view'
  | 'consentView'
  | 'phone'
  | 'clinicalView'
  | 'duplicates'
  | 'definitions'
  | 'packageTemplates'
  | 'voucherOptions';

export interface CustomerRouteSpec {
  /** Additional functional permission checked before customer lookup. */
  readonly requiresAppointmentView?: boolean;
  readonly target: CustomerTarget;
  readonly check: CustomerCheck;
  /** Body of the call (POST routes); a GET sends none. */
  readonly body?: () => unknown;
  /** US-CUS-02: opening the id of a merged customer goes to the kept profile (if in scope, else
   * 404); the expected outcome on a merged fixture is the kept customer's. */
  readonly followsMerge?: boolean;
  /** The route has a `:photoId` the matrix fills (a real photo of the target when it has one). */
  readonly photoParam?: boolean;
  /** The route has a `:pid` the matrix fills (a real package of the target when it has one). */
  readonly packageParam?: boolean;
  /** Each 200 writes one audit row of this action on the customer (invariants 7, 8). */
  readonly audit?: 'customer.clinical_viewed' | 'customer.phone_viewed';
  /** Status of the permitted call when it is not the handler's success status (with `note`). */
  readonly ok?: number;
  readonly okCode?: string;
  readonly note?: string;
}

/** The permission the documents name for each check; the route's declared permission must be it.
 * permissions.md §2 and §7.1 item 2h: the profile, lists, consents (S3-12), tag and field
 * definitions (S3-10c), duplicates (S3-11) read with customer.view; the full phone with
 * customer.phone.full (US-CUS-04); skin/health reads with customer.clinical.view (US-CUS-09). */
export const CUSTOMER_PERMISSION_OF: Record<CustomerCheck, string> = {
  view: 'customer.view',
  consentView: 'customer.view',
  phone: 'customer.phone.full',
  clinicalView: 'customer.clinical.view',
  duplicates: 'customer.view',
  definitions: 'customer.view',
  packageTemplates: 'customer.package',
  voucherOptions: 'customer.order',
};

/** POST routes that only read (no business data changes; phone reveal and the signed photo URL
 * write an audit row; the bulk lookup returns names and masked phones and writes none, like
 * GET /customers). */
export const CUSTOMER_READ_POSTS: ReadonlySet<string> = new Set([
  'POST /customers/:id/phone/reveal',
  'POST /customers/:id/clinical/photos/:photoId/url',
  'POST /customers/lookup',
]);

/** The read routes of the customer matrix. Write routes (S3-20d) are not listed here. */
export const CUSTOMER_READ_ROUTE_SPECS: Record<string, CustomerRouteSpec> = {
  'GET /customers': { target: 'list', check: 'view' },
  'POST /customers/lookup': { target: 'list', check: 'view' },
  'GET /customers/duplicates': { target: 'none', check: 'duplicates' },
  'GET /customer-tags': { target: 'none', check: 'definitions' },
  'GET /customer-fields': { target: 'none', check: 'definitions' },
  'GET /orders': { target: 'none', check: 'view' },
  'GET /customer-package-templates': { target: 'none', check: 'packageTemplates' },
  'GET /voucher-options': { target: 'none', check: 'voucherOptions' },
  'GET /customers/:id': { target: 'customer', check: 'view', followsMerge: true },
  // Interpretation (to confirm): the timeline is a section of the profile (US-CUS-07) opened from
  // US-CUS-02, so the merged id goes to the kept customer's timeline as the profile does.
  'GET /customers/:id/timeline': { target: 'customer', check: 'view', followsMerge: true },
  'GET /customers/:id/appointments': {
    target: 'customer',
    check: 'view',
    followsMerge: true,
    requiresAppointmentView: true,
  },
  'GET /customers/:id/consents': { target: 'customer', check: 'consentView' },
  // S19-03b: the order list joins the customer profile routes; a merged id follows one step.
  'GET /customers/:id/orders': { target: 'customer', check: 'view', followsMerge: true },
  // S33-05a: the return history of one order; the matrix has no order to fill :oid with.
  'GET /customers/:id/orders/:oid/returns': {
    target: 'customer',
    check: 'view',
    followsMerge: true,
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'the literal :oid is no order (404 after the permission and scope gates). Cases: test/customer/customer-order-returns-http.test.ts.',
  },
  // S13-01b: one package, read with customer.view coverage only (permissions.md §7.12).
  'GET /customers/:id/packages/:pid': {
    target: 'customer',
    check: 'view',
    followsMerge: true,
    packageParam: true,
  },
  // S13-01c: the package list and the usage list of one package, read like the single package.
  'GET /customers/:id/packages': { target: 'customer', check: 'view', followsMerge: true },
  'GET /customers/:id/packages/:pid/usages': {
    target: 'customer',
    check: 'view',
    followsMerge: true,
    packageParam: true,
  },
  // S20-01a: the payment list and the debt summary, read like the order list.
  'GET /customers/:id/payments': { target: 'customer', check: 'view', followsMerge: true },
  'GET /customers/:id/billing': { target: 'customer', check: 'view', followsMerge: true },
  'POST /customers/:id/phone/reveal': {
    target: 'customer',
    check: 'phone',
    body: () => ({}),
    audit: 'customer.phone_viewed',
  },
  'GET /customers/:id/clinical': {
    target: 'customer',
    check: 'clinicalView',
    audit: 'customer.clinical_viewed',
  },
  'GET /customers/:id/clinical/notes': {
    target: 'customer',
    check: 'clinicalView',
    audit: 'customer.clinical_viewed',
  },
  'POST /customers/:id/clinical/photos/:photoId/url': {
    target: 'customer',
    check: 'clinicalView',
    body: () => ({}),
    photoParam: true,
    audit: 'customer.clinical_viewed',
  },
};

interface RouteLike {
  readonly verb?: string;
  readonly route: string;
  readonly permission?: string | undefined;
}

const verbOf = (r: RouteLike) => r.verb ?? r.route.split(' ', 1)[0]!;

/** A mounted customer read route: permission customer.* or a path under /customer*, GET or one of
 * the read-only POSTs (a route there with another permission still needs an entry), the import,
 * export, portal and outreach routes aside (the CUSTOMER_*_ROUTES sets below). */
export const isCustomerReadRoute = (r: RouteLike): boolean =>
  (r.permission?.startsWith('customer.') === true ||
    (r.route.split(' ')[1] ?? '').startsWith('/customer')) &&
  (verbOf(r) === 'GET' || CUSTOMER_READ_POSTS.has(r.route)) &&
  !CUSTOMER_IMPORT_ROUTES.has(r.route) &&
  !CUSTOMER_EXPORT_ROUTES.has(r.route) &&
  !CUSTOMER_PORTAL_ROUTES.has(r.route) &&
  !CUSTOMER_OUTREACH_ROUTES.has(r.route);

/** Mounted customer read routes without an entry in `specs` (a new route turns the matrix red). */
export const missingCustomerSpecs = (
  rows: readonly RouteLike[],
  specs: Readonly<Record<string, unknown>>,
): string[] =>
  rows
    .filter(isCustomerReadRoute)
    .filter((r) => !(r.route in specs))
    .map((r) => r.route);

/** Entries of `specs` that name no mounted customer read route. */
export const staleCustomerSpecs = (
  rows: readonly RouteLike[],
  specs: Readonly<Record<string, unknown>>,
): string[] => {
  const mounted = new Set(rows.filter(isCustomerReadRoute).map((r) => r.route));
  return Object.keys(specs).filter((k) => !mounted.has(k));
};

// S3-20d: coverage of EVERY customer route (reads above, writes in the matrix file). A customer
// route is a mounted route whose permission is customer.* or whose path is under /customer*.

/** Routes under /customer* that are no customer data access: the tag catalogue and custom field
 * definitions are written with tenant.settings (§7.1 item 2h, S3-10c), whole-spa settings with no
 * customer scope; their four cases are in test/customer/customer-definitions-http.test.ts. The
 * matrix checks they still declare tenant.settings, so a customer.* route never hides here. */
export const CUSTOMER_SETTINGS_ROUTES: ReadonlySet<string> = new Set([
  'POST /customer-tags',
  'PATCH /customer-tags/:id',
  'POST /customer-fields',
  'PATCH /customer-fields/:id',
]);

/** S7-14c/d: the import routes (customer.import, permissions.md §2) read or write no customer the
 * matrix model reaches: a whole-file upload whose rows name their branch. Their four cases (no
 * customer.import 403, all 201, branch scope 403 (S15-06a), the other tenant untouched) are in
 * test/customer-import/import-preview-http.test.ts and the generic permission matrix; the customer
 * matrix checks they still declare customer.import. */
export const CUSTOMER_IMPORT_ROUTES: ReadonlySet<string> = new Set([
  'GET /customers/imports/template',
  'POST /customers/imports',
  'GET /customers/imports/:id',
  'POST /customers/imports/:id/confirm',
  // Match import: test/customer-import/match-import.test.ts
  'GET /customers/match-imports/template',
  'POST /customers/match-imports',
  'GET /customers/match-imports/:id',
  'POST /customers/match-imports/:id/confirm',
  'GET /customers/match-imports/:id/rows',
  'GET /customers/match-imports/:id/rows/download',
  // List into a segment (segment-import-spec.md): test/customer-import/segment-upload.test.ts
  'POST /customers/match-imports/:id/segment',
  'POST /customers/match-imports/:id/rows/:row/decision',
]);

/** S7-15c: export jobs have their own HTTP contract tests, not customer-profile matrix cells. */
export const CUSTOMER_EXPORT_ROUTES: ReadonlySet<string> = new Set([
  'POST /customers/exports',
  'GET /customers/exports/:id',
  'GET /customers/exports/:id/download',
]);

/** S11-06a: the staff portal routes are checked by the generic permission matrix and
 * test/portal/portal-staff-http.test.ts, not customer-profile matrix cells. */
export const CUSTOMER_PORTAL_ROUTES: ReadonlySet<string> = new Set([
  'GET /customers/:id/portal',
  'POST /customers/:id/portal/code',
  'POST /customers/:id/portal/code/:codeId/reveal',
  'POST /customers/:id/portal/revoke',
  'POST /conversations/:id/portal-code', // S24-03a3
]);

/** S30-02a: an appointment write under a customer path (appointment.create, not customer.*). Its
 * scope cases are in test/booking/appointment-walk-in-http.test.ts; the customer matrix checks it
 * still declares appointment.create. */
export const CUSTOMER_APPOINTMENT_WRITE_ROUTES: ReadonlySet<string> = new Set([
  'POST /customers/:id/walk-in',
]);

/** S34-01b, S34-02b: the customer's Zalo accounts and conversations and the phone lookup
 * (customer.view plus chat.send). The generic permission matrix, test/chat/outreach-http.test.ts
 * and test/chat/phone-lookup(-confirm)-http.test.ts check them, not the customer-profile matrix cells. */
export const CUSTOMER_OUTREACH_ROUTES: ReadonlySet<string> = new Set([
  'GET /customers/:id/zalo-accounts',
  'POST /customers/:id/conversations',
  'GET /customers/zalo-lookups/accounts',
  'POST /customers/zalo-lookups',
  'POST /customers/zalo-lookups/confirm',
]);

/** A mounted customer route (read or write): permission customer.* or a path under /customer*,
 * the settings, import, export, portal, appointment write and outreach routes aside. */
export const isCustomerRoute = (r: RouteLike): boolean =>
  (r.permission?.startsWith('customer.') === true ||
    (r.route.split(' ')[1] ?? '').startsWith('/customer')) &&
  !CUSTOMER_SETTINGS_ROUTES.has(r.route) &&
  !CUSTOMER_IMPORT_ROUTES.has(r.route) &&
  !CUSTOMER_EXPORT_ROUTES.has(r.route) &&
  !CUSTOMER_PORTAL_ROUTES.has(r.route) &&
  !CUSTOMER_APPOINTMENT_WRITE_ROUTES.has(r.route) &&
  !CUSTOMER_OUTREACH_ROUTES.has(r.route);

/** Mounted customer routes without an entry in `specs` (a new route turns the matrix red). */
export const missingCustomerRoutes = (
  rows: readonly RouteLike[],
  specs: Readonly<Record<string, unknown>>,
): string[] =>
  rows
    .filter(isCustomerRoute)
    .filter((r) => !(r.route in specs))
    .map((r) => r.route);

/** Entries of `specs` that name no mounted customer route. */
export const staleCustomerRoutes = (
  rows: readonly RouteLike[],
  specs: Readonly<Record<string, unknown>>,
): string[] => {
  const mounted = new Set(rows.filter(isCustomerRoute).map((r) => r.route));
  return Object.keys(specs).filter((k) => !mounted.has(k));
};
