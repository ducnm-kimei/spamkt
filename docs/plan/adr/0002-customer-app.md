# ADR 0002: App khách hàng (PWA `/khach/`), phiên khách riêng, kênh `app`

Trạng thái: Đề xuất (2026-12-05), phạm vi đã chốt bởi chủ dự án · Ngày: 2026-12-05 · Quyết định của chủ dự án: [`decisions/2026-12-05-customer-app.md`](../decisions/2026-12-05-customer-app.md) (D1–D12, **chuẩn**, không hỏi lại) · Mẫu: [`docs/design/customer-app/`](../../design/customer-app/README.md) · Story: [`KH-customer-app.md`](../user-stories/KH-customer-app.md) · ERD: `erd.md` mục 18, quyết định 67–80 · Task: [`tasks/S10.md`](../tasks/S10.md)

## Bối cảnh

- Brief §1 xếp "app khách hàng" vào Phase 2 (React Native). Chủ dự án chốt 05/12/2026 làm **PWA khách hàng ngay ở Phase 1** (sprint S10, song song S9), giữ app native ở Phase 2 (D1, D12). Brief chỉ đọc; quyết định này thay brief §1 ở điểm đó, giống Q-74 với kho.
- Hiện có: trang đặt lịch công khai chỉ qua **link có token** gắn khách + cơ sở (`apps/api/src/modules/booking/public/public-booking.controller.ts:56`, `booking_links` yêu cầu `customer_id`, `conversation_id`), giữ chỗ gắn link (`hold.service.ts:57`); Web Push chỉ cho nhân viên (`push_subscriptions.user_id`, `session_id` → `user_sessions`, `push-subscriptions.repository.ts:24`); service worker nhân viên ở phạm vi `/` (`apps/web/lib/pwa-registration.tsx:31`, `apps/web/app/manifest.ts:21`); `MessagingChannel` ở `packages/shared/src/messaging.ts:408`, `CHANNEL_KINDS = ['zalo_personal','zalo_oa']` (`:7`); dữ liệu da mã hóa, cần đồng ý, audit mỗi lần xem (`customer/clinical/clinical-access.ts:50,102`), URL ảnh ký 300 giây (`platform/storage/clinical-storage.ts:237`); OTP chưa có kênh (`auth/otp-channel.ts:48`); không có cờ "công khai" trên dịch vụ/cơ sở.
- Bất biến `CLAUDE.md` 1–10 giữ nguyên. App khách là **một chủ thể mới** (khách hàng) chứ không phải nhân viên: RLS cách ly tenant, nhưng **không** cách ly khách với khách trong cùng tenant, nên mọi truy vấn của app khách phải lọc thêm theo `customer_id` của phiên.

## Phương án đã xét

1. Thêm trang khách vào `apps/web`. Rẻ khi dựng, nhưng trộn bundle, service worker, manifest, i18n và phiên của hai đối tượng khác nhau trong một app; một lỗi route có thể đưa khách vào màn nhân viên hoặc ngược lại.
2. **Workspace Next.js riêng `apps/customer-web`, cùng subdomain tenant ở `/khach/`, cùng `apps/api`** (chọn, D8).
3. Subdomain riêng cho khách (`<spa>.khach.spa-co.shop`) hoặc domain riêng. Tách nguồn gốc sạch nhất, nhưng thêm chứng chỉ, DNS, `tenant_domains` và lối cài PWA thứ hai; chủ dự án đã chọn đường dẫn trên cùng subdomain (D8).
4. Đăng nhập bằng OTP SMS: tốn phí, cần nhà cung cấp; chủ dự án loại (D3, "Không SMS").

## Quyết định

### 1. Ứng dụng và định tuyến (D8)

- Workspace mới `apps/customer-web` (Next.js App Router, `basePath: '/khach'`, `output: 'standalone'`), Dockerfile `deploy/docker/customer-web.Dockerfile`, service Compose `customer-web`. Tự được npm workspaces nhận (`package.json` `apps/*`).
- Caddy (dev `deploy/docker/Caddyfile`; production theo file S9 tạo ở `deploy/server/`): `/khach` và `/khach/*` → `customer-web:3000` **không** bỏ tiền tố; `/api/*` → api như hiện có; còn lại → `web`. Thứ tự matcher: `/api*`, `/healthz`, `/readyz`, `/khach*` trước khối `web`.
- Gọi API bằng đường dẫn tương đối `/api/portal/...` (cùng nguồn gốc, không CORS). Client sinh từ OpenAPI (`make gen`) như `apps/web`.
- **Tenant chỉ lấy từ Host đã kiểm** (`platform/tenant/tenant.ts` `TenantMiddleware`, `lookup_tenant`). App và API không nhận `spaId`/`tenantId` từ client để chọn tenant; tham số như vậy nếu có thì bị bỏ qua (không ghi đè, D8). Host Super Admin (`PLATFORM_HOST`) không phục vụ `/khach`.
- App tắt (`portal_settings.enabled = false`), gói không có tính năng `customer_app`, hoặc tenant tạm ngưng: mọi route `/api/portal/*` trả 404 `PORTAL_UNAVAILABLE` cùng một thân lỗi (không lộ lý do), `/khach/` hiện trang "App chưa mở".

### 2. Service worker, manifest, lưu trữ trình duyệt

- SW khách `/khach/sw.js`, đăng ký `scope: '/khach/'`; manifest `/khach/manifest.webmanifest` sinh theo tenant (tên spa, màu chủ đạo, icon từ logo hoặc icon mặc định, `start_url: '/khach/'`, `scope: '/khach/'`, `id: '/khach/'`). Manifest không chứa token, SĐT hay dữ liệu cá nhân.
- SW nhân viên (`apps/web/sw/worker.ts`, phạm vi `/`) **bỏ qua** mọi request có đường dẫn bắt đầu `/khach` (không precache, không fallback điều hướng, không xử lý fetch) và không xóa cache có tiền tố `khach-`. Trang dưới `/khach/` do SW khách điều khiển (phạm vi cụ thể hơn thắng); test coexist chạy cả hai thứ tự cài.
- SW khách: precache vỏ app và tài nguyên tĩnh, cache tên `khach-<build>`; **network-only** cho `/api/*` và mọi ảnh dữ liệu da (URL ký); API của portal trả `Cache-Control: no-store`. Không xếp hàng ghi khi offline; màn offline nói rõ đặt lịch/chat cần mạng.
- `localStorage`/`sessionStorage` dùng chung nguồn gốc với app nhân viên: mọi khóa của app khách có tiền tố `khach:`, không lưu dữ liệu cá nhân (chỉ bản nháp chọn dịch vụ/cơ sở/giờ, cờ đã ẩn lời mời cài).
- Lời mời cài: chỉ hiện sau khi nội dung đầu đã hiện; Chromium dùng `beforeinstallprompt` khi khách bấm; iPhone hướng dẫn Safari › Chia sẻ › Thêm vào MH chính; trình duyệt trong Zalo/Facebook hướng dẫn mở trình duyệt ngoài + sao chép link; ẩn 7 ngày khi bỏ qua; không hiện ở chế độ standalone. Cài app không đồng nghĩa xin quyền thông báo.

### 3. Phiên khách, tách khỏi nhân viên (D3, D4)

- Bảng mới `customer_login_links` (token 32 byte ngẫu nhiên, lưu digest SHA-256, **dùng một lần**, hạn 15 phút, nguồn `zalo`|`staff_copy`|`staff_qr`, người cấp) và `customer_sessions` (token phiên 32 byte, lưu digest, **hạn tuyệt đối 90 ngày**, `revoked_at` + lý do). Cùng RLS tenant; tra theo digest **trong `withTenant(hostTenant)`** nên phiên gắn tenant tự nhiên.
- Cookie `spa_portal` `HttpOnly`, `Secure` (theo `AUTH_COOKIE_SECURE`), `SameSite=Lax`, `Path=/api/portal`. Khác tên, khác path với cookie nhân viên `spa_refresh` (`Path=/api/auth`). Guard nhân viên (`AuthGuard`) **không** nhận cookie khách; guard khách (`CustomerSessionGuard`, module `portal`) **không** nhận JWT nhân viên. Route portal mang `@Public()` đối với guard nhân viên và `@CustomerSession()` cho route riêng tư; `SameOriginGuard` vẫn áp cho mọi request ghi.
- **Yêu cầu link** (`POST /api/portal/auth/link`, thân `{ phone }`): chuẩn hóa `normalizePhone`, tra `customer_identities` theo blind index; điều kiện gửi: khách chưa gộp, có hội thoại 1–1 trên tài khoản `zalo_personal` đang `active` gắn Zalo ID của khách (đã nhắn/kết bạn với cơ sở). Có thì tạo link và đưa tin hệ thống `origin='system'` qua `queueSystemMessage` (`chat/send/outbound.repository.ts:305`) vào **hàng đợi gửi của tài khoản đó** ở ưu tiên `reminder` (thấp hơn chat tay, bất biến 6; D3). Nhiều hội thoại: lấy hội thoại có tin gần nhất. **Mọi trường hợp** (khớp, không khớp, không có Zalo, bị giới hạn tốc độ nhẹ) trả cùng `202` và cùng thân; thời gian phản hồi san bằng (làm việc gửi ở job nền) để không dò được SĐT có trong CRM (D3). SĐT lạ không tạo khách (D4).
- Giới hạn tốc độ (Redis, khóa HMAC như `public-booking-limiter.ts:34`): theo SĐT (3/15 phút, 6/ngày), theo IP (10/15 phút), theo tenant (200/giờ); vượt thì vẫn `202` nhưng không gửi (ghi số đếm, không ghi SĐT). Giá trị qua env `PORTAL_RATE_LIMITS`.
- **Mở link:** `GET /khach/dang-nhap#t=<token>` (token ở fragment nên không vào log Caddy/Referer); trang hiện nút "Đăng nhập", bấm mới `POST /api/portal/auth/exchange` (GET không tiêu link, vì Zalo xem trước link). Đổi thành công: link `used_at`, tạo phiên, đặt cookie, audit `portal.login` (actor `customer`). Link hết hạn/đã dùng/sai → cùng một lỗi `LOGIN_LINK_INVALID`.
- **Nhân viên "Gửi link app"** (D4, quyền mới `customer.portal_invite`): trong hồ sơ khách, gửi qua Zalo (cùng đường hàng đợi) khi có hội thoại, hoặc tạo link sao chép/QR (hạn 15 phút, một lần). Audit `portal.link_issued` (actor user, không ghi token).
- **Thu hồi:** khách đăng xuất; nhân viên "Đăng xuất app khách" (cùng quyền); gộp khách (S3-11) thu hồi phiên của hồ sơ bị gộp; gỡ định danh SĐT/Zalo không thu hồi tự động (phiên gắn `customer_id`, không gắn SĐT); tenant tạm ngưng chặn mọi phiên (mốc cắt như nhân viên, Q-19 (a)); app tắt chặn nhưng không xóa phiên. Thu hồi là vĩnh viễn (trigger như `user_sessions`).
- Không có mật khẩu, OTP SMS, tự đăng ký (D3, "Không làm").

### 4. Phần công khai: công bố tường minh (D2, D10)

- Bảng `portal_settings` (một dòng mỗi tenant: bật/tắt, tên hiển thị, logo, ảnh bìa, màu chủ đạo, giới thiệu, hiện giá tham khảo, số giờ tối thiểu để khách tự hủy, lời nhắc trước buổi), `portal_branches` (cơ sở được công bố + SĐT công khai, link Zalo công khai, thứ tự), `portal_services` (dịch vụ được công bố + mô tả công khai riêng, thứ tự). **Không công bố = không tồn tại** với API công khai (404 kể cả khi đoán id).
- DTO công khai là **danh sách trường cho phép** (ERD mục 18): không trả `services.description` nội bộ (mô tả công khai là trường riêng, điền sẵn khi công bố, nhân viên sửa), không `branches.phone_e164` trừ khi đã chép sang SĐT công khai, không nhân viên, không phòng/giường. Giá chỉ khi `show_prices` bật và dịch vụ có giá, ghi "giá tham khảo".
- Ảnh thương hiệu ở S3 `tenants/<tenant_id>/portal/…`, phục vụ qua URL ký 1 giờ trong DTO; tải lên bằng presigned POST giới hạn loại/kích thước (mẫu `clinical-storage.ts:133`).
- Route: `GET /api/portal/public/home`, `/branches`, `/branches/:id`, `/services`, `/services/:id`, `/slots` (giờ trống, không giữ chỗ), `/manifest`. Giới hạn tốc độ theo IP như trang đặt lịch.

### 5. Đặt lịch trong app (D8)

- Khách chưa đăng nhập chọn cơ sở, dịch vụ, ngày, giờ (bản nháp trong `sessionStorage`); bấm "Đặt lịch" thì đăng nhập rồi quay lại bản nháp; server **kiểm lại** dịch vụ/cơ sở công bố và khả dụng, tạo giữ chỗ 15 phút (`appointment_holds` thêm loại `portal` gắn `customer_id`, không link) rồi yêu cầu → lịch `pending` vào luồng duyệt hiện có. `appointments.source` thêm `customer_app`. Idempotency-Key như route hiện có.
- Tối đa 3 lịch `pending` đang mở mỗi khách tạo từ app (như 3 link sống).
- Hủy: khách tự hủy lịch `confirmed`/`proposed` khi còn ≥ `cancel_min_hours` trước giờ hẹn (mặc định 24); lịch `pending` và đổi giờ đi qua "Nhắn spa" (máy trạng thái giữ đúng Q-37 (a), không thêm cạnh; Q-81).
- Thông báo kết quả: push khách (mục 7) + tin Zalo theo mẫu hiện có nếu khách có hội thoại Zalo ở cơ sở đó (tìm hội thoại thay cho `booking_links.conversation_id`), không có thì `customer_not_notified` như hiện có. Link token cũ (`/dat-lich/<token>`) giữ nguyên. Link chung không xác minh (Q-38) **vẫn đóng**: app chỉ đặt lịch sau khi đăng nhập.

### 6. Kênh `app` trong `MessagingChannel` (D5)

- `CHANNEL_KINDS` thêm `'app'`; mỗi cơ sở được công bố có một `channel_accounts` loại `app` (tạo idempotent khi bật app/công bố cơ sở; không phiên, không `session_enc`; `send_limits` không giãn). Kênh `app` cài đặt `MessagingChannel` **trong `apps/api`** (`modules/channel/app/app-channel.ts`), không qua `apps/zalo-gateway`, không import zca-js (bất biến 5 giữ nguyên).
- Tin vào: `POST /api/portal/messages` (chữ ≤ 2.000 ký tự, khóa idempotency do client sinh = `external_message_id`) → `withTenant`: tìm/tạo hội thoại `(channel_account_id app của cơ sở, thread_id = customer_id)` gắn `customer_id`, ghi `messages` (`direction=in`, `origin=customer`), outbox `message.received` **trong cùng transaction**; khách gửi lại cùng khóa không tạo tin thứ hai (unique như tin Zalo). Từ đó realtime, quy tắc chia khách, push nhân viên, SLA, quyền xem chạy như tin Zalo (bất biến 2). Bền vì ghi DB trong request (bất biến 4: không có bước "sự kiện thô" ngoài DB).
- Tin ra: nhân viên trả lời trong hộp chat như Zalo → `messages queued` → job `message.send` vào `send-<channel_account_id app>` (bất biến 6, không có đường gửi bỏ qua hàng đợi) → `AppChannel.send` đánh dấu `sent` (tin nằm sẵn trong DB) → outbox `portal.message_delivered` → push khách. Campaign **không** gửi qua kênh `app` (D9 "không campaign qua push"; bộ lọc người nhận campaign giữ `zalo_personal`).
- Cơ sở nhận chat app: cơ sở chính của khách; không có thì cơ sở của lịch gần nhất; không có thì cơ sở công bố duy nhất; nhiều thì khách chọn một lần (Q-79).
- App khách lấy tin bằng hỏi định kỳ 5 giây khi màn chat đang mở + push khi đóng (Q-80); không mở Socket.IO cho khách ở Phase 1. Chỉ chữ ở Phase 1; ảnh/tệp để sau.
- Tin hệ thống (link đăng nhập, thông báo lịch) đi qua kênh Zalo, không hiện trong chat app.

### 7. Web Push cho khách (D9)

- Bảng `customer_push_subscriptions` gắn `customer_session_id` (FK, phiên thu hồi thì không gửi; cùng cách mã hóa endpoint/khóa `_enc` như `push_subscriptions`). Dùng chung transport (`push-transport.ts:26`) và cặp khóa VAPID của hệ thống (`platform/config/push.ts`; cấu hình production thuộc S9); **tách** bộ chọn người nhận: chỉ đúng khách của phiên.
- Sự kiện gửi: lịch được duyệt/đề xuất giờ/từ chối/hủy, nhắc trước giờ hẹn (gắn vào job nhắc lịch S5 hiện có), spa trả lời tin. **Không** campaign, ưu đãi, quảng cáo. Chế độ riêng tư của tenant (`effectivePushPrivacy`) bật thì thân thông báo chung chung, không giờ hẹn, không nội dung tin.

### 8. Dữ liệu da cho chính khách (D6, bất biến 7)

- Khách xem dữ liệu da của **chính mình**: ảnh trước/sau, chỉ số buổi (điểm sức khỏe da, mức sắc tố), ghi chú buổi, hồ sơ da (tình trạng da, dị ứng, chống chỉ định). Ghi chú/ảnh có `visibility = 'internal'` không bao giờ trả cho app.
- Điều kiện: đồng ý loại mới `portal_clinical_view` (ghi `consents`, `method = 'customer_app'`, khách tự bấm trong app trước lần xem đầu, rút lại được) **và** đồng ý lưu dữ liệu `clinical_data` hiện có đang `granted`. Thiếu một → 403 `CONSENT_REQUIRED`, app hiện màn đồng ý.
- Mỗi lần gọi API chi tiết dữ liệu da ghi audit `customer.clinical_viewed` actor `customer` (`audit_logs.actor_kind` thêm `customer`, `actor_id = customer_id`) cùng transaction; URL ảnh ký 300 giây; SW không cache; không log nội dung. Không có route nào nhận `customerId` từ client: luôn lấy từ phiên.

### 9. Gói liệu trình (D7, trả lời Q-35)

- `customer_packages` (khách, dịch vụ, cơ sở hoặc mọi cơ sở, số buổi, hạn dùng, giá tham khảo chỉ hiển thị, trạng thái) và `customer_package_usages` (append-only: lượt tự trừ theo lịch hoàn thành, lượt chỉnh tay, lượt đảo). Số buổi đã dùng = tổng lượt; không có cột số buổi ghi tay.
- Tự trừ: handler `appointment.completed` **ghép vào chỗ ghép handler hiện có** (`platform/queue/worker.module.ts:170-191`, `Promise.allSettled`, không đổi payload sự kiện), chạy trong `withTenant`; chọn gói còn buổi, còn hạn, cùng khách + dịch vụ (+ cơ sở nếu gói gắn cơ sở), hạn gần nhất trước; unique `(tenant_id, appointment_id)` trên lượt tự trừ làm idempotent. Không gói phù hợp: không làm gì. Đối soát 48 giờ theo tenant như kho (S8-12).
- Không thanh toán, công nợ (Phase 2). Nhắc gia hạn: nhãn trong hồ sơ khách và thẻ trong app khi còn ≤ 1 buổi hoặc ≤ 14 ngày tới hạn (Q-83); không tự nhắn Zalo.

### 10. Cờ tính năng (D1, D11, D12)

- Hai giá trị mới trong `plans.features` (cơ chế như `inventory`, `packages/shared/src/inventory-plan.ts`): `customer_app` (app khách dùng được) và `customer_app_phase2` (màn Phase 2: điểm/hạng/ưu đãi, Đơn hàng, tổng chi tiêu). Super Admin bật bằng đổi gói qua hàm đã duyệt; **mặc định tắt** cho gói của spa thật; seed dev bật cả hai cho tenant demo.
- Trong tenant: `portal_settings.enabled` (Cài đặt › App khách hàng, D10). App chạy khi **cả** gói có `customer_app` **và** tenant bật.

### 11. Quyền mới (permissions.md §7.12)

| Quyền | Phạm vi | Mặc định (Q-82) | Dùng cho |
| --- | --- | --- | --- |
| `portal.settings` | `branch`, `all` | Chủ sở hữu `all`, Quản lý `branch`, khác tắt | Cài đặt › App khách hàng; phần toàn tenant (bật app, thương hiệu, giá, công bố dịch vụ) cần `all`; công bố + SĐT/Zalo công khai của cơ sở cần phạm vi phủ cơ sở |
| `customer.portal_invite` | `assigned`, `branch`, `all` | Chủ sở hữu `all`, Quản lý `branch`, Sale `assigned`, KTV/Bác sỹ tắt | "Gửi link app", "Đăng xuất app khách" |
| `customer.package` | `assigned`, `branch`, `all` | Chủ sở hữu `all`, Quản lý `branch`, Sale `assigned`, KTV/Bác sỹ tắt | tạo/sửa/hủy gói, chỉnh tay số buổi; **xem** gói theo `customer.view` |

Chỉ số buổi và đánh dấu nội bộ của ghi chú/ảnh dùng `customer.clinical.note` hiện có. Chống leo thang và xóa cache quyền như mọi quyền (bất biến 3). Phiên khách không có quyền `module.action` nào; mọi route portal lọc theo `customer_id` của phiên.

## Hệ quả

- Thêm một app, một Dockerfile, một service Compose, một route Caddy: `make build-images`, `make web-check`, `make web-build` phải bao cả `apps/customer-web` (S10-01). Cổng `scripts/workflow-stable/verify.sh` chỉ ánh xạ `apps/web/*`, `apps/zalo-gateway/*` sang bộ test workspace (`verify.sh:77`); test thay đổi trong `apps/customer-web` vẫn chạy (khớp `*.test.ts(x)`), nhưng thêm ánh xạ cả workspace là sửa cổng (vùng chủ dự án) — ghi `OWNER-REPORT.md`, không sửa trong phiên cook.
- Một chủ thể mới (`customer`) trong audit và trong guard: mọi PR chạm `modules/portal` là vùng nhạy cảm (tối thiểu R2; migration có GRANT, auth, dữ liệu da là R3).
- `MessagingChannel` có cài đặt thứ hai trong lõi, chứng minh lõi không phụ thuộc zca-js; `zalo_oa` vẫn chừa chỗ.
- Hai SW cùng nguồn gốc là điểm dễ hỏng nhất: S10-01 có test cả hai thứ tự cài, S10-13 có e2e.
- Khách có link đăng nhập trong Zalo: ai cầm điện thoại mở khóa của khách vào được app trong 15 phút; chấp nhận như rủi ro của chính kênh Zalo (D3). Dữ liệu da vẫn cần đồng ý riêng trong app.
- Phase 2 (app native, điểm thưởng, bán hàng) gắn vào sau: phiên khách và API `/api/portal` dùng lại được cho app native (đổi cookie sang header token là việc của Phase 2).
