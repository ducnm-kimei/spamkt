# Customer PWA — brainstorm and delivery proposal

Date: 2026-12-05; decisions updated 2026-12-06. Status: draft; confirmed owner decisions are recorded below, with remaining implementation choices proposed. This is a planning report, not a runner-ready sprint task file.

## Cập nhật điều phối 06/12/2026 — chờ chủ dự án chốt phạm vi customer

- **Chủ dự án cập nhật trong phiên này:** S8 đang hoàn tất S8-10 rồi chạy cổng. Dùng thông tin này cho lịch điều phối; snapshot task S8 trong báo cáo trước không phải trạng thái vận hành mới nhất.
- **Lịch đã chốt:** hoàn thiện planning customer trong lúc chờ S8; triển khai customer khi manager bước vào đợt test. Không đặt việc hoàn tất test manager, toàn bộ S9 hoặc pilot campaign thành điều kiện bắt đầu viết app customer.
- Khi triển khai song song, đợt test manager dùng một commit cố định và stack riêng. Customer dùng worktree/Compose riêng; thay đổi backend chung được tích hợp vào một mốc kiểm thử tiếp theo, không làm trôi bản manager đang test.
- **Trạng thái plan:** đã có khung CP-0…CP-5 và đề xuất ranh giới kỹ thuật; chưa có bộ story/task customer đủ để runner chạy. Đã ghi nhận C2/C3/C4/C6 và phần tài khoản gửi link của C5; C1, kênh báo kết quả lịch và chuẩn giao diện còn mở. Chi tiết tại `docs/plan/reports/customer-pwa-decision-review-2026-12-06.md`.
- **Baseline đề nghị để chốt:** V1 hoàn chỉnh gồm danh mục công khai, tài khoản cơ bản, đặt lịch có xác thực và Lịch hẹn của tôi. Danh mục công khai vẫn được làm trước trong trình tự triển khai; việc hoàn tất phần đó chưa đồng nghĩa đã hoàn tất toàn bộ V1 đề nghị. Đây là đề xuất C1, chưa được chủ dự án duyệt trong lượt này.
- Thiết kế danh tính/ownership và hợp đồng booking ở CP-0; giao diện và tích hợp đăng nhập có thể làm gần cuối theo định hướng ban đầu.
- Kiểm tra lại link artifact ngày 06/12 chỉ nhận được trang vỏ “Claude Artifact”, chưa đọc được các màn. Chưa có căn cứ nghiệm thu giống mẫu; danh sách màn trong báo cáo chốt plan là đề xuất chức năng.

### Quyết định đã ghi nhận — cập nhật C5

- **C2 — đính chính theo chủ dự án:** dùng tài khoản Zalo của spa **đã kết nối vào hệ thống** để tra Zalo khách **theo số điện thoại** và gửi link cấp/khôi phục truy cập; bỏ phương án SMS. Khách không phải liên kết Zalo trước hoặc chủ động nhắn trước mới được tra/gửi. C5 cụ thể hóa tài khoản gửi và hai mục đích gửi link; cách đăng nhập thường ngày cần được đặc tả.
- **C3:** spa xác nhận liên kết hồ sơ CRM lần đầu cho khách cũ; không mở lịch sử chỉ vì trùng SĐT. Tạo tài khoản portal và được quyền xem hồ sơ CRM cũ là hai bước riêng.
- **C4:** khách được đặt lịch và xem trạng thái, không tự hủy. Thao tác liên hệ/nhận đề xuất giờ bám luồng booking đã duyệt và cần hợp đồng API customer riêng.
- **C5 — chủ dự án cập nhật:** chủ cơ sở dùng **một tài khoản Zalo đã kết nối hệ thống, chuyên gửi link tạo tài khoản và link đặt lại mật khẩu tới Zalo khách được tìm theo SĐT**. “Đã liên kết” nói về account gửi của spa. Phạm vi gửi của tài khoản này chỉ có hai mục đích đó; kênh gửi kết quả duyệt lịch, đề xuất giờ và nhắc lịch còn cần chốt riêng.
- **C6:** phần cá nhân đợt này giới hạn ở tài khoản cơ bản, lịch hẹn và lịch sử dịch vụ được phép xem; liệu trình/số buổi, điểm, thanh toán và dữ liệu da/sức khỏe để sau. C1 vẫn cần xác nhận phạm vi V1 tổng thể.

**Luồng đã làm rõ:** SĐT khách → account Zalo của spa đã kết nối hệ thống tra người nhận → lấy UID theo chính account gửi → gửi link tạo tài khoản/reset qua hàng đợi → khách mở link và hoàn tất thao tác.

**Đặc tả cần đưa vào CP-0/CP-4:** chọn account gửi đã kết nối trong đúng tenant/cơ sở; chuẩn hóa SĐT, tích hợp tra người nhận qua gateway, quyền cấp lại link, token một lần/hết hạn/thu hồi, trạng thái không tìm thấy/không gửi được/hết hạn mức/mất kết nối. Với reset, SĐT đích lấy từ tài khoản cần khôi phục ở server; không cho yêu cầu reset đổi đích nhận tùy ý. Việc chọn account gửi không tự yêu cầu kết nối thêm account thứ hai hay mở toàn bộ Q-27.

Tra cứu và gửi link có rate limit theo tài khoản qua gateway/hàng đợi; Zalo ID kết quả luôn kèm `channel_account_id`. Không chép UID giữa các account, không coi kết quả tra SĐT hoặc việc gửi link là đã chứng minh quyền vào hồ sơ CRM cũ; C3 vẫn áp dụng. Thiết kế token và nội dung gửi phải giữ bí mật của link trong log, audit, lịch sử/xem trước hội thoại và payload hàng đợi/outbox. Đây là yêu cầu thiết kế, chưa phải bằng chứng đã triển khai.

## 1. Confirmed direction

- Each spa provides its customers with a web link. The experience is a tenant-branded web app/PWA.
- Customers can browse branches and services without signing in.
- Offer installation/addition to the Home Screen, while keeping normal browser access fully usable.
- Implement login near the end, after the customer experience is largely complete.
- Develop the customer workstream in parallel with the manager workstream.
- Owner clarification: each spa has its own subdomain; the customer app queries that spa's subdomain. The owner also raised querying by spa ID as an alternative. Use validated hostname resolution as the authoritative tenant boundary; a supplied spa ID cannot override it.
- Visual reference supplied by the owner: https://claude.ai/artifact/NDx9nrG6qPgNH7SJDQAJCr.

The artifact URL returned its JavaScript viewer shell, not the application screens. Its UI and feature inventory have **not** been inspected. Obtain an exported source file or screenshots of all screens/states before claiming visual fidelity or finalizing the screen backlog. The plan below is based on the owner's written requirements.

This direction introduces a customer PWA workstream earlier than the previous native-only Phase 2 outline. Native delivery is not a dependency of this workstream. Incorporate this owner direction into the roadmap and architecture when the implementation plan is approved; do not interpret it as approval for payments, loyalty or clinical data access.

## 2. Product proposal

### Public experience — initial release

1. Open the spa link and immediately see its identity, branches and services.
2. Show a dismissible install invitation after the initial content is visible.
3. Browse a branch: public address, opening hours, public contact information, available services.
4. Browse services: category, description, duration, reference price when published, and branches offering the service.
5. Open a service or branch directly from a shared URL; preserve that destination when moving to an external browser.
6. Contact the selected branch by phone or its approved Zalo contact link.

Proposed navigation: Home, Branches, Services, Account. Add Booking/My appointments after confirming their scope against the artifact. One branch should work as naturally as multiple branches; do not require a branch picker when there is only one option.

Public content must be intentionally published. Operationally active branches/services are not automatically public. Public business phone numbers are distinct from customer phone numbers and staff personal contact details.

### Proposed booking extension

- Allow visitors to choose branch/service and prepare a non-sensitive draft.
- Build date/time selection and result screens in the preview using fixtures first.
- Proposed production boundary: require customer authentication before creating a real hold or submitting a booking from the general catalog. After authentication, revalidate service, branch and availability; a selected time is not a reservation.
- Keep the existing token-based booking experience operational with its current authorization. A general spa link is not a customer booking token.
- Do not issue a new real anonymous booking flow before explicitly resolving the scope deferred by Q-38.
- Preserve the existing approval state machine; requests initially remain pending unless a separately approved policy says otherwise.

### Personal experience — late integration

Design loading, guest, signed-in, expired-session and empty states early. Implement real login/session/account linkage near the end, using the confirmed Zalo delivery direction in C2/C5. The personal feature boundary in C6 includes My appointments, basic account details and permitted completed-service history; the overall V1 milestone remains subject to C1. Treatment packages, points, payments and clinical records are deferred. Customer push remains a separate, unconfirmed feature.

## 3. Installation behavior

- The app may display its own invitation automatically; the operating system install dialog cannot be guaranteed on first load.
- On supporting Chromium browsers, capture `beforeinstallprompt` and invoke its prompt only after the customer taps the install action.
- On iPhone, provide instructions to open in Safari when necessary and use Share / Add to Home Screen. Wording should match supported OS versions.
- For Zalo/Facebook embedded browsers, offer external-browser guidance and a copy-link fallback. Do not assume the embedded browser exposes installation or that an external browser can always be opened programmatically.
- Allow dismissal and suppress repeat invitations for a proposed seven-day cooldown. Hide the invitation in standalone mode and after a supported install event. Installation detection is best effort across browsers.
- Manifest name, icons, theme and launch URL identify the current spa. Launch URLs never contain booking tokens, login tokens or personal data.
- Installation does not imply notification permission. Ask for push separately only if customer push is subsequently included.
- Cache static shell/assets; first release uses network-only business API data. Offline state explains that live data and booking are unavailable; do not queue appointment writes offline.

Reference: https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/How_to/Trigger_install_prompt (retrieved 2026-12-05).

## 4. Architecture proposal and existing seams

### Separate frontend, shared business source

- Proposed new Next.js workspace: `apps/customer-web`.
- Existing manager frontend remains `apps/web`; both consume `apps/api`.
- New public API boundary: proposed `apps/api/src/modules/customer-portal` with allowlisted public DTOs, tenant resolution from the validated Host and `withTenant` for all tenant data access.
- Keep public catalog and authenticated customer endpoints distinct. Customer ownership checks are separate from staff assignment scopes.
- Share contracts/types through dedicated files in `packages/shared`; keep app-specific components, messages, routes and service worker assets in the customer workspace.
- Generate the production API client from OpenAPI. Preview fixtures implement the agreed contracts and must not be available as an authentication bypass in production.
- Tenant API origin: `https://<slug>.spa-co.shop`, using the spa's registered subdomain. Customer requests target that origin; the shared API resolves the validated Host through `lookup_tenant`, then runs queries through `withTenant(resolvedTenantId, ...)`. One subdomain does not require a separate API process or database.
- Proposed same-origin customer entry: `https://<slug>.spa-co.shop/khach/`, reverse-proxied to `apps/customer-web`, with `/api/*` routed to `apps/api`. Keep relative API URLs in the frontend. The entry path is proposed; the owner has confirmed per-spa subdomains, not this exact path. Audit existing root service worker behavior before approving this route split: a customer `/khach/` worker, scoped manifest/start URL and navigation fallback must coexist with the manager worker without interception or cache leakage. Browser storage is shared on the same origin, so namespace customer caches/storage and use distinct customer session cookies and authentication audiences.
- Proposed public requests: `GET /api/public/customer-portal/branches` and `GET /api/public/customer-portal/services?branchId=<id>`. These are new contracts to implement, not existing endpoints. Branch/service IDs must belong to the resolved tenant and be published. Never forward an arbitrary client-supplied hostname as trusted tenant context.
- A `spaId` may appear in bootstrap data or requests for consistency checking. If supplied, it must match the host-resolved tenant; reject mismatches without exposing the other tenant. It is not a credential, does not authorize personal data access and must not select `withTenant` context. A central API queried solely by untrusted `spaId` is outside this plan and the current Host-based architecture.
- Bind customer sessions to the validated tenant. Domain/TLS/routing and service worker coexistence form an explicit integration task. The frontend workspaces remain independently developed even when exposed on one tenant origin.
- Avoid two canonical install origins for the same spa at launch. Custom-domain redirects and existing installed PWAs require an explicit migration policy if introduced later.

### Evidence from the inspected checkout (`8e699eea`)

| Existing seam | Evidence | Implication |
| --- | --- | --- |
| Monorepo supports application workspaces | `package.json:6` | A new app still needs Docker, lint, build, generated client and verification wiring. |
| Public booking is token-based | `apps/api/src/modules/booking/public/public-booking.controller.ts:56` | A general public catalog API must be added. |
| Public service projection and slot calculation | `apps/api/src/modules/booking/public/public-booking.service.ts:92`, `:122` | Reuse business rules through service boundaries, not staff DTOs. |
| Holds require booking-link ownership | `apps/api/src/db/schema/index.ts:4244`; `apps/api/src/modules/booking/hold.service.ts:42` | Customer-session booking requires a deliberate ownership/source extension. |
| Customer appointment endpoint is staff-facing | `apps/api/src/modules/booking/customer-appointments.controller.ts:29` | Do not expose this endpoint to customers by granting staff permissions. |
| Staff `own` scope means assigned performer | `apps/api/src/modules/booking/appointment-scope.ts:18` | Customer ownership requires a different predicate. |
| Internal appointment DTO includes notes | `apps/api/src/modules/booking/appointment-dto.ts:23` | Customer DTOs must explicitly exclude internal fields. |
| Staff OTP delivery is unavailable | `apps/api/src/modules/auth/otp-channel.ts:47` | It does not implement the chosen customer Zalo account-creation/reset-link flow; add dedicated customer contracts and delivery work. |
| Phone lookup has a queue contract but its Zalo adapter is unsupported | `apps/zalo-gateway/src/channel/send-queue.ts:47`, `:85`; `apps/zalo-gateway/src/channel/zca-adapter.ts:209` (checked at `5417f66e`) | Add the gateway/core lookup integration for customer creation/reset; the existing connected sender alone does not complete the phone-to-Zalo delivery flow. |
| Push subscriptions reference staff sessions | `apps/api/src/modules/push/push-subscriptions.repository.ts:24` | Customer push is an additional feature, not immediately reusable as-is. |

Public API tests must cover correct-tenant published access, hidden/archived data, tenant suspension, cross-tenant IDs, pagination/rate limits and absence of internal fields. Authenticated customer tests additionally cover unauthenticated access, another customer in the same tenant, another tenant and revoked sessions. RLS alone does not isolate customers within one tenant.

## 5. Delivery plan

The CP labels below are proposal identifiers, not allocated sprint IDs or supported runner targets. Each row must be expanded into small tasks and PRs with referenced stories and verification commands before execution.

| Phase | Deliverable | Dependencies | Exit criteria |
| --- | --- | --- | --- |
| CP-0: reference and contracts | Artifact screen inventory; public/private states; public DTOs; route map; ADR draft; customer identity/CRM linkage, connected Zalo sender and phone-lookup contracts; fixtures for two spa brands and one/multiple branches | Artifact export for exact UI; C1, appointment-notification and owner URL/publication decisions for production | Every screen classified; fields mapped; app/data boundaries agreed; phone-to-Zalo lookup, sender selection, secret handling and lookup/send-failure states specified. |
| CP-1: independent app shell | Next.js workspace, responsive navigation, branding, i18n, fixture provider, Docker/build/test integration | CP-0 contracts; wireframe fallback can precede artifact export | Opens without login; deep links and refresh work; 390/1280 px screenshots; build and scoped checks pass. |
| CP-2A: public catalog UI | Home, branch list/detail, service list/detail, filters, contact links, loading/empty/error states | CP-1 | Full guest journey works with fixtures; branch switches reset invalid service selections; long text and missing images handled. |
| CP-2B: public catalog API | Published field projection, filtering, tenant resolution, generated contracts, content publication policy | CP-0; reviewed source data; migration if needed | Real Postgres authorization/publication tests pass; no customer or internal data exposed; unpublished records inaccessible by direct ID. |
| CP-2C: installable PWA | Manifest/icons, customer-scoped service worker, install invitation, iOS/in-app-browser guidance, offline/update states | CP-1; canonical origin and route split for final device checks | Correct spa icon/name/launch destination; refusal does not obstruct browsing; manager/customer workers and caches coexist; updates do not strand old shell clients. |
| CP-3: functional preview and public integration | Connect catalog UI to real public API; optional booking/account/my-appointments preview screens | CP-2A/B; artifact scope confirmed | Public release can run without auth; private preview only uses isolated fixtures; no fake success or fake appointments in production. |
| CP-4: login near completion | Customer session boundary, phone lookup and creation/reset-link delivery from the spa's connected Zalo account, spa-confirmed CRM linkage, recovery/logout, auth UI and draft resume | CP-3 visual/UX acceptance; CP-0 identity/login/CRM-linkage and lookup/sender contracts | Authentication affects only private actions; public browsing remains anonymous; wrong-customer/wrong-tenant, expired/reused link, lookup/send-failure and quota tests pass; resume validates stale selections. |
| CP-5: private integration and pilot | If approved: real holds/booking and My appointments; manager integration, device UAT, rollout | CP-4; approved booking extension and migration integration | Customer submits once, manager sees/approves once, customer sees current status; concurrent final slot has one winner; session expiry and retries do not duplicate writes. |

Public catalog/PWA can be released after CP-3 and device checks. CP-4/5 complete the authenticated experience without delaying the first guest-facing release. Optional booking must not be implied as delivered by the public release.

### Verification to include in execution tasks

- All implementation commands run in Docker through `make`.
- Bootstrap must wire the new workspace into `make lint`, `make web-check`, build and scoped test targets; explicitly extend those targets if they currently check only `apps/web`. Do not treat existing manager-only checks as customer-app evidence.
- Use `make gen` / `make gen-check` for API changes, `make migrate` plus catalog gate for schema changes, appropriate Vitest suites and SQL isolation tests; pending migrations must work in one transaction.
- `make build-images` for the new runtime/Docker wiring; customer E2E must be wired into a documented make target before its task is marked done.
- Browser E2E: anonymous browse, deep links, failed API/retry, no forced login, disabled tenant, tenant branding isolation, host/spa-ID mismatch rejection, manager/customer service worker coexistence, returning from login, expired draft/slot, another customer's ID.
- Customer auth delivery: connected sender in the correct tenant; phone lookup on that sender with no prior customer Zalo link/conversation required; correct UID binding; lookup not found/blocked/quota reached; reset destination cannot be changed through the request; single-use/expired/revoked links; a link preview must not consume a credential; disconnected sender and delayed/retried sends; no raw credential exposure through logs, audit, chat history or previews. Use fake Zalo lookup/delivery; possession of a creation/reset link does not bypass C3 CRM approval.
- Real-device owner UAT: Android Chrome installation, iPhone Safari Home Screen installation, standalone reopening, and a Zalo-opened link with external-browser fallback. Mocked install events prove UI logic only.
- Existing booking and manager regressions run when shared booking logic changes. Tests use fake external providers; agents do not call real Zalo or send real OTPs.

## 6. Parallel development agreement

The owner has authorized parallel development. Independence is at the frontend/workstream level; both products still share booking, catalog and tenant data.

| Lane | Owned scope | Coordination |
| --- | --- | --- |
| Customer UI/PWA | `apps/customer-web`, customer-specific fixtures/messages/tests | Can progress against frozen contracts without waiting for manager UI completion. |
| Customer API | `modules/customer-portal`, dedicated shared contract files, tests | Additive APIs; shared business modules change only through small reviewed integration PRs. |
| Manager | Existing manager screens and current manager tasks | Consumes the same business records; no dependency on customer presentation code. |

- Separate worktree and Compose project/ports for each active lane, based on the current `dev` when execution begins. Respect the repository-wide maximum parallelism rather than adding an unlimited extra pool.
- One integration owner handles shared `package-lock.json`, root config, Compose/Caddy, `openapi.json`, generated clients, schema/index and migration journal edits. These files are not independent merge surfaces.
- Keep migrations additive and serialize allocation/journal integration; do not independently assign identical migration numbers.
- Customer UI can use fixtures while real APIs are developed. Fixtures never masquerade as live data and never bypass production authorization.
- Changes needed in the manager to publish catalog content form a named integration task, rather than silently becoming a dependency of all customer UI work. Dev preview can use seeded publication metadata; production waits for an approved publication mechanism.
- Roll out behind a per-tenant customer-portal flag. Disabling it blocks new live access and writes; the offline shell contains no cached personal/business API responses.
- Multi-branch fixtures can exercise the UI now. Production multi-branch provisioning must still respect current plan limits and the deferred Q-27 work; the UI does not unlock those platform capabilities.

## 7. Decisions needed by milestone

| Decision | Recommendation | Needed before |
| --- | --- | --- |
| Artifact screens and assets | Owner provides exported HTML/React source or screenshots, including navigation/modal states | CP-0 visual scope and final UI acceptance |
| Customer URL | Per-spa subdomain confirmed by owner. Use `https://<slug>.spa-co.shop` for API queries; proposed customer entry `/khach/` needs route/service-worker coexistence review | CP-1 production routing, CP-2C final install identity |
| Public content publication | Explicit per-tenant/per-record publication with allowlisted fields; use existing operational records as source | CP-2B production API |
| Booking scope | Build UI after catalog; authenticate before real session-based holds/submission; existing token flow stays separate | CP-3 booking preview and CP-5 integration |
| Login method and account recovery | C2/C5: use the spa's system-connected Zalo account to look up the customer's Zalo by phone, then send creation/reset links. No prior customer Zalo linking or inbound chat is required. Specify ordinary login, lookup and secure delivery contracts in CP-0; SMS is no longer an option in this plan | CP-0 contracts; CP-4 implementation |
| CRM linkage | C3: spa confirms initial access to an existing CRM profile; phone matching or Zalo lookup alone grants no access. Specify new-customer, wrong/recycled-phone and merged-profile handling | CP-0 contracts; CP-4 implementation |
| Appointment notifications | C5 only settles the creation/reset sender. Choose where approval/rejection/proposed-time/reminder messages reach customers, including those without a usable branch Zalo conversation | CP-5 live booking integration |
| Personal features in artifact | C6 boundary is recorded above; C1 and visual inventory still need confirmation. Q-35 is not resolved by this plan | CP-3 personal UI scope |

## 8. Review evidence and limitations

- Inspected the current planning documents, relevant booking/auth/push code and monorepo workspace configuration.
- Retrieved the supplied artifact viewer shell; the artifact screens were not accessible through the available web fetch tool.
- No application implementation, deployment or runner start is part of this report. Owner decisions C2/C3/C4/C6 and the dedicated creation/reset sender in C5 are recorded; a finished authentication design or working delivery integration is not claimed.
- Application tests/builds were not run because this change adds a planning document only. Documentation diff checks are reported separately in the conversation.
