# ADR 0002: App khách hàng (PWA `/khach/`), tài khoản khách và liên kết CRM

Trạng thái: Thiết kế theo phạm vi chủ dự án đã chốt · Cập nhật: 2026-12-07 · **Thắng hết: [A1–A17](../decisions/2026-12-07-customer-app-owner-answers.md)** · Nguồn chuẩn: [U1–U16](../decisions/2026-12-07-customer-app-unified.md), thay D1–D12 và mọi diễn đạt mâu thuẫn trong [báo cáo cuối §1–5](../reports/customer-app-final-plan-2026-12-07.md); mặc định kỹ thuật lấy từ §2 · Mẫu: [`docs/design/customer-app/`](../../design/customer-app/README.md) · Story: [`KH-customer-app.md`](../user-stories/KH-customer-app.md) · ERD: `erd.md` mục 18, quyết định 67–80 · Task: [`tasks/S10.md`](../tasks/S10.md), [`S11.md`](../tasks/S11.md)…[`S15.md`](../tasks/S15.md) (S10-00/27 đã hoàn tất tài liệu nền)

## Bối cảnh

- Brief §1 xếp "app khách hàng" vào Phase 2 (React Native). Chủ dự án chốt làm **PWA khách hàng ngay ở Phase 1** (S10…S14, độc lập S9), giữ app native ở Phase 2. U16 cho lập kế hoạch ngay, code khi manager vào đợt test và S8 đã đóng; không chờ S9/pilot campaign. Brief chỉ đọc; quyết định này thay brief §1 ở điểm đó, giống Q-74 với kho.
- Nền đã có: booking token (`apps/api/src/modules/booking/public/public-booking.controller.ts:56`); push gắn phiên nhân viên (`apps/api/src/modules/push/push-subscriptions.repository.ts:24`); SW nhân viên phạm vi `/` (`apps/web/lib/pwa-registration.tsx:31`, `apps/web/app/manifest.ts:21`); hai loại kênh `zalo_personal`/`zalo_oa` (`packages/shared/src/messaging.ts:7`); consent/audit clinical (`apps/api/src/modules/customer/clinical/clinical-access.ts:50,102`) và URL ảnh ký 300 giây (`apps/api/src/platform/storage/clinical-storage.ts:237`).
- Tra SĐT thật **chưa có**: `apps/zalo-gateway/src/channel/zca-adapter.ts:209` trả `unsupported`; hàng đợi có làn lookup và ưu tiên chat tay (`apps/zalo-gateway/src/channel/send-queue.ts:86,127,404`), mặc định lookup 10/giờ (`apps/zalo-gateway/src/channel/send-limits.ts:46,154`). `customers.birth_date` nullable (`apps/api/src/db/schema/index.ts:1518`); credentials nhân viên và mốc đổi mật khẩu riêng (`apps/api/src/db/schema/index.ts:421,430`) chỉ làm mẫu. Customer auth, lookup thật và công bố công khai là việc tương lai.
- Bất biến `CLAUDE.md` 1–10 giữ nguyên. App khách là **một chủ thể mới** (khách hàng) chứ không phải nhân viên: RLS cách ly tenant, nhưng **không** cách ly khách với khách trong cùng tenant, nên mọi truy vấn của app khách phải lọc thêm theo `customer_id` của phiên.

## Phương án đã xét

1. Thêm trang khách vào `apps/web`. Rẻ khi dựng, nhưng trộn bundle, service worker, manifest, i18n và phiên của hai đối tượng khác nhau trong một app; một lỗi route có thể đưa khách vào màn nhân viên hoặc ngược lại.
2. **Workspace Next.js riêng `apps/customer-web`, cùng subdomain tenant ở `/khach/`, cùng `apps/api`** (chọn, U1 kế thừa D8).
3. Subdomain riêng cho khách (`<spa>.khach.spa-co.shop`) hoặc domain riêng. Tách nguồn gốc sạch nhất, nhưng thêm chứng chỉ, DNS, `tenant_domains` và lối cài PWA thứ hai; chủ dự án đã chọn đường dẫn trên cùng subdomain (U1).
4. Đăng nhập bằng OTP SMS: tốn phí, cần nhà cung cấp; chủ dự án loại (U7, "Không SMS").

## Quyết định

### 1. Ứng dụng và định tuyến (U1)

- Workspace mới `apps/customer-web` (Next.js App Router, `basePath: '/khach'`, `output: 'standalone'`), Dockerfile `deploy/docker/customer-web.Dockerfile`, service Compose `customer-web`. Tự được npm workspaces nhận (`package.json` `apps/*`).
- Caddy (dev `deploy/docker/Caddyfile`; production theo file S9 tạo ở `deploy/server/`): `/khach` và `/khach/*` → `customer-web:3000` **không** bỏ tiền tố; `/api/*` → api như hiện có; còn lại → `web`. Thứ tự matcher: `/api*`, `/healthz`, `/readyz`, `/khach*` trước khối `web`.
- Gọi API bằng đường dẫn tương đối `/api/portal/...` (cùng nguồn gốc, không CORS). Client sinh từ OpenAPI (`make gen`) như `apps/web`.
- **Tenant chỉ lấy từ Host đã kiểm** (`apps/api/src/platform/tenant/tenant.ts:305,318`, `TenantMiddleware`, `lookup_tenant`). App và API không nhận `spaId`/`tenantId` từ client để chọn tenant; tham số như vậy nếu có thì bị bỏ qua (không ghi đè, U1). Host Super Admin (`PLATFORM_HOST`) không phục vụ `/khach`.
- App tắt (`portal_settings.enabled = false`), gói không có tính năng `customer_app`, hoặc tenant tạm ngưng: mọi route `/api/portal/*` trả 404 `PORTAL_UNAVAILABLE` cùng một thân lỗi (không lộ lý do), `/khach/` hiện trang "App chưa mở".

### 2. Service worker, manifest, lưu trữ trình duyệt

- SW khách `/khach/sw.js`, đăng ký `scope: '/khach/'`; manifest `/khach/manifest.webmanifest` sinh theo tenant (tên spa, màu chủ đạo, icon từ logo hoặc icon mặc định, `start_url: '/khach/'`, `scope: '/khach/'`, `id: '/khach/'`). Manifest không chứa token, SĐT hay dữ liệu cá nhân.
- SW nhân viên (`apps/web/sw/worker.ts`, phạm vi `/`) **bỏ qua** mọi request có đường dẫn bắt đầu `/khach` (không precache, không fallback điều hướng, không xử lý fetch) và không xóa cache có tiền tố `khach-`. Trang dưới `/khach/` do SW khách điều khiển (phạm vi cụ thể hơn thắng); test coexist chạy cả hai thứ tự cài.
- SW khách: precache vỏ app và tài nguyên tĩnh, cache tên `khach-<build>`; **network-only** cho `/api/*` và mọi ảnh dữ liệu da (URL ký); API của portal trả `Cache-Control: no-store`. Không xếp hàng ghi khi offline; màn offline nói rõ đặt lịch cần mạng.
- `localStorage`/`sessionStorage` dùng chung nguồn gốc với app nhân viên: mọi khóa của app khách có tiền tố `khach:`, không lưu dữ liệu cá nhân (chỉ bản nháp chọn dịch vụ/cơ sở/giờ, cờ đã ẩn lời mời cài).
- Lời mời cài: chỉ hiện sau khi nội dung đầu đã hiện; Chromium dùng `beforeinstallprompt` khi khách bấm; iPhone hướng dẫn Safari › Chia sẻ › Thêm vào MH chính; trình duyệt trong Zalo/Facebook hướng dẫn mở trình duyệt ngoài + sao chép link; ẩn 7 ngày khi bỏ qua; không hiện ở chế độ standalone. Cài app không đồng nghĩa xin quyền thông báo.

### 3. Tài khoản, xác minh và phiên khách, tách khỏi nhân viên (U6–U9)

- Thiết kế mới: `customer_accounts` (SĐT đã xác minh, luôn liên kết một `customer_id`), `customer_credentials` tách hoàn toàn credentials nhân viên, mật khẩu **Argon2id**; `customer_verification_codes`, `customer_sessions`. Mã ít entropy lưu **keyed digest (HMAC)**, ticket/secret phiên ngẫu nhiên mạnh lưu digest, không lưu bản rõ. Mọi truy cập qua `withTenant(hostTenant)` dưới RLS.
- Cookie `spa_portal` `HttpOnly`, `Secure` (theo `AUTH_COOKIE_SECURE`), `SameSite=Lax`, `Path=/api/portal`. Khác tên, khác path với cookie nhân viên `spa_refresh` (`Path=/api/auth`). Guard nhân viên (`AuthGuard`) **không** nhận cookie khách; guard khách (`CustomerSessionGuard`, module `portal`) **không** nhận JWT nhân viên. Route portal mang `@Public()` đối với guard nhân viên và `@CustomerSession()` cho route riêng tư; `SameOriginGuard` vẫn áp cho mọi request ghi.
- **Bắt đầu đăng ký/quên mật khẩu:** `POST /api/portal/auth/start`, `{phone, purpose: register|reset}`; mọi số đúng cú pháp nhận **cùng 202 và cùng body**, công việc thực hiện bất đồng bộ bất kể có CRM/tài khoản/Zalo hay không. Không lộ tồn tại qua phản hồi/thời gian; rate limit SĐT/IP/tenant bằng khóa HMAC trước lookup/gửi, hết quota vẫn phản hồi trung tính. Với reset, đích gửi ràng buộc SĐT tài khoản ở server.
- **Sender duy nhất (A2):** Owner chọn `portal_settings.sender_channel_account_id` từ tài khoản `zalo_personal` đã kết nối, `active`, cùng tenant; chỉ dùng gửi **mã xác thực** (thông báo lịch theo §5), **không tạo account thứ hai**. Cache lookup theo **tenant/account/SĐT**, giữ UID + `globalId` khi có; UID luôn kèm `channel_account_id`, không chép giữa account. Lookup qua làn riêng **≤ 30/giờ/account (A16, S15-13 triển khai)**, mọi gửi qua hàng đợi per-account, ưu tiên dưới chat tay; không quét SĐT hàng loạt. Sender rớt/hết quota/không tìm thấy: trạng thái giao nhận trung tính, thử lại sau hoặc mã tại quầy.
- **Mã → ticket:** mã từ xa 6 số, hết hạn 5 phút, tối đa 5 lần sai/mã, gửi lại sau 60 giây (mặc định kỹ thuật báo cáo §2). `POST /api/portal/auth/verify` đúng mới cấp `verification_ticket` ngắn hạn, **một lần**, ràng buộc tenant/SĐT/mục đích; mã tiêu thụ nguyên tử, hết hạn/đã dùng là trạng thái kết thúc không đảo lại. Mã không bao giờ vào log/audit/lịch sử hội thoại/preview/echo persistence/outbox, kể cả echo đến trước kết quả gửi; hàng đợi chuyển bí mật tạm thời qua đường bảo vệ riêng, không dùng lưu tin hội thoại thông thường. **Che mã ở gateway (diễn giải kỹ thuật):** tin mã mang một mẫu câu cố định; gateway che 6 chữ số của mọi sự kiện tự gửi khớp mẫu **trước** khi ghi hàng đợi bền, nên không phụ thuộc thứ tự echo/`msgId` và vẫn giữ bất biến 4.
- **Đăng ký (A1, A6, A17):** ticket `register` mới mở form họ tên, mật khẩu, đồng ý điều khoản (lưu thời điểm + phiên bản). Mã đúng là đủ để **tự liên kết hồ sơ**: (1) hồ sơ giữ SĐT đã xác minh (theo `merged_into_id` nếu đã gộp); (2) không có thì hồ sơ có `zalo_uid` trên **đúng tài khoản gửi**; (3) không có thì hồ sơ cùng `globalId` mà lookup trả trong **cùng tenant**; (4) không có thì tạo `customers` nguồn `customer_app` + identities. Thêm SĐT/UID còn thiếu, account và tiêu ticket cùng transaction; dùng unique/cơ chế nguyên tử S15-14 để tránh đua với tin vào. Không đối chiếu tên/ngày sinh, không ghi đè tên hồ sơ. Proof server giữ tuple tenant/account/UID/globalId từ lookup đã gắn với mã; client không cung cấp hay thay đổi tuple. Trước khi chọn, mọi định danh đã có phải cùng hồ sơ giữ lại; xung đột trả lỗi trung tính, không tự gộp/ghi đè hoặc cấp phiên vào hồ sơ tranh chấp; giữ proof chưa tiêu để retry sau xử lý trong thời hạn.
- Mọi account đều có `customer_id` do server xác lập từ proof; không nhận `customerId` từ client.
- **Đổi SĐT (A11):** tài khoản gắn `customer_id`, không đổi theo SĐT trong CRM; nhân viên sửa số không khóa hay chuyển tài khoản.
- **Đăng nhập hằng ngày:** `POST /api/portal/auth/login` bằng SĐT + mật khẩu, lỗi thống nhất, giới hạn thử/khóa tăng dần. **Reset:** ticket `reset` mới mở form mật khẩu mới; tiêu ticket một lần, đổi credentials và thu hồi mọi phiên cũ vĩnh viễn. Không SMS, không gửi link đăng nhập mỗi lần.
- **Dự phòng tại quầy:** nhân viên có `customer.portal_invite` cấp mã/QR từ hồ sơ khách, một lần, hạn 15 phút, thay bước Zalo; proof ràng buộc tenant/SĐT/mục đích và ngữ cảnh hồ sơ đã kiểm quyền, đăng ký bằng mã quầy liên kết đúng hồ sơ đã cấp mã. Audit cấp mã actor user chỉ ghi id/trạng thái, không ghi mã/QR/secret.
- **Phiên:** secret 32 byte ngẫu nhiên, lưu digest, **hạn tuyệt đối 90 ngày**, `revoked_at` + lý do; audit `portal.login` actor khách. Khách logout, nhân viên thu hồi, reset, gộp khách đều cắt phiên liên quan; gỡ định danh không tự mở quyền mới. Tenant tạm ngưng chặn phiên theo mốc cắt Q-19 (a); app tắt chặn, không xóa phiên. Thu hồi **vĩnh viễn**, bật app/quyền trở lại không phục hồi phiên đã thu hồi; kiểm account/phiên/quyền sở hữu tại server mỗi lần truy cập.

### 4. Phần công khai: công bố tường minh (U2, U14)

- Bảng `portal_settings` (một dòng mỗi tenant: bật/tắt, tên hiển thị, logo, ảnh bìa, màu chủ đạo, giới thiệu, hiện giá tham khảo, sender tại §3, lời nhắc trước buổi), `portal_branches` (cơ sở được công bố + SĐT công khai, link Zalo công khai, thứ tự), `portal_services` (dịch vụ được công bố + mô tả công khai riêng, thứ tự). **Không công bố = không tồn tại** với API công khai (404 kể cả khi đoán id).
- DTO công khai là **danh sách trường cho phép** (ERD mục 18): không trả `services.description` nội bộ (mô tả công khai là trường riêng, điền sẵn khi công bố, nhân viên sửa), không `branches.phone_e164` trừ khi đã chép sang SĐT công khai, không nhân viên, không phòng/giường. Giá chỉ khi `show_prices` bật và dịch vụ có giá, ghi "giá tham khảo".
- Ảnh thương hiệu ở S3 `tenants/<tenant_id>/portal/…`, phục vụ qua URL ký 1 giờ trong DTO; tải lên bằng presigned POST giới hạn loại/kích thước (mẫu `apps/api/src/platform/storage/clinical-storage.ts:133`).
- Route: `GET /api/portal/public/home`, `/branches`, `/branches/:id`, `/services`, `/services/:id`, `/slots` (giờ trống, không giữ chỗ), `/manifest`. Giới hạn tốc độ theo IP như trang đặt lịch.

### 5. Đặt lịch trong app (U5)

- Khách chưa đăng nhập chọn cơ sở, dịch vụ, ngày, giờ (bản nháp trong `sessionStorage`); bấm "Đặt lịch" thì đăng nhập rồi quay lại bản nháp; server **kiểm lại** dịch vụ/cơ sở công bố và khả dụng, tạo giữ chỗ 15 phút (`appointment_holds` thêm loại `portal` gắn `customer_id`, không link) rồi yêu cầu → lịch `pending` vào luồng duyệt hiện có. `appointments.source` thêm `customer_app`. Idempotency-Key như route hiện có.
- Tối đa 3 lịch `pending` đang mở mỗi khách tạo từ app (như 3 link sống).
- Khách **không tự hủy** ở mọi trạng thái, không cấu hình ngưỡng hủy; được xem/chấp nhận đề xuất giờ, liên hệ spa để hủy/đổi qua gọi hoặc mở Zalo. Máy trạng thái giữ Q-37 (a), không thêm cạnh; Q-81 chốt theo U5.
- Thông báo lịch (không dùng sender của mã): tin tự động về lịch đi qua Zalo khách chat gần nhất trong danh sách của cơ sở có lịch, chưa chat thì Zalo mặc định của cơ sở (A15), kể cả chưa có hội thoại trước: duyệt/đổi/từ chối/hủy/đề xuất giờ/nhắc lịch; chống trùng, qua hàng đợi dưới chat tay. Trong app luôn có trạng thái lịch/giao nhận, manager thấy **"Chưa báo khách"** khi không gửi được (`customer_not_notified`); push mục 7 bổ sung, không coi queued là đã báo. Link token cũ (`/dat-lich/<token>`) giữ nguyên; link chung không xác minh (Q-38) **vẫn đóng**.

### 6. Liên hệ ngoài app và điều hướng (U4, U12, U15)

- Chỉ có nút **gọi/mở Zalo cơ sở** từ dữ liệu liên hệ đã công bố; bỏ tab Tin nhắn, không AI, không hội thoại/polling/unread trong app. Q-79/Q-80 hết hiệu lực; không thêm route nhắn tin hay loại kênh: `CHANNEL_KINDS` giữ `['zalo_personal','zalo_oa']` (`packages/shared/src/messaging.ts:7`), zca-js chỉ ở `apps/zalo-gateway`.
- Bốn tab: **Trang chủ, Liệu trình, Lịch hẹn, Tài khoản**. Tab 3 chỉ là Đơn hàng khi cờ Phase 2 hiện có bật; Tài khoản có thông tin cơ bản, đổi mật khẩu, thông báo, logout và liên hệ spa. Mẫu U15 áp dụng trừ tab Tin nhắn; không dựng backend bán hàng/tích điểm.

### 7. Web Push cho khách trong V1 (U13)

- Bảng `customer_push_subscriptions` gắn `customer_session_id` (FK, phiên thu hồi thì không gửi; endpoint/khóa `_enc`), tách subscription/phiên/audience nhân viên. Tái dùng transport (`apps/api/src/modules/push/push-transport.ts:26`) và VAPID (`apps/api/src/platform/config/push.ts`; production thuộc S9); chỉ gửi đúng khách sở hữu lịch, **kiểm lại** phiên/quyền sở hữu lúc gửi. Xin quyền riêng sau cài PWA hoặc khi khách chủ động bật.
- Chỉ thông báo **lịch hẹn**: duyệt/đổi/đề xuất giờ/từ chối/hủy/nhắc trước giờ. Không push trả lời tin, campaign, ưu đãi, quảng cáo. Chế độ riêng tư tenant bật thì thông báo chung chung, không nội dung/giờ hẹn. Không thay trạng thái trong app hoặc nhãn "Chưa báo khách" của kênh Zalo.

### 8. Dữ liệu da cho chính khách (U10, bất biến 7)

- Khách xem dữ liệu da của **chính mình**: ảnh trước/sau, chỉ số buổi (điểm sức khỏe da, mức sắc tố), ghi chú buổi, hồ sơ da (tình trạng da, dị ứng, chống chỉ định). Ghi chú/ảnh có `visibility = 'internal'` không bao giờ trả cho app. **A3:** Chủ sở hữu cài mặc định cho toàn spa; chưa cài thì ảnh và buổi mới hiện, ghi chú bác sỹ ẩn, dữ liệu có trước ẩn; công tắc từng mục giữ nguyên.
- Điều kiện: đồng ý loại mới `portal_clinical_view` (ghi `consents`, `method = 'customer_app'`, khách tự bấm trong app trước lần xem đầu, rút lại được) **và** đồng ý lưu dữ liệu `clinical_data` hiện có đang `granted`. Thiếu một → 403 `CONSENT_REQUIRED`, app hiện màn đồng ý.
- Mỗi lần xem dữ liệu da ghi audit `customer.clinical_viewed` actor `customer` (`audit_logs.actor_kind` thêm `customer`, `actor_id = customer_id`) cùng transaction; URL ảnh ký 300 giây; SW không cache; không log nội dung. Quyền sở hữu luôn từ **customer đã liên kết với account của phiên**, không từ `customerId` client. Liên kết không thay thế hai consent trên.

### 9. Gói liệu trình (U11, trả lời Q-35; [G1–G5](../decisions/2026-12-16-multi-service-packages.md) cập nhật 16/12/2026)

- **Catalog trước** (G3): `service_packages` + `service_package_items` (1–5 dịch vụ, mỗi dòng 1–100 buổi) với mô tả và ảnh (key `tenants/<tenant_id>/portal/…`, upload qua `portal-assets`), nạp từ Excel theo khuôn import khách S7; công bố lên app khách qua `portal_packages` đúng khuôn `portal_services`.
- **Gói khách**: `customer_packages` là đầu gói (tiêu đề, cơ sở hoặc mọi cơ sở, hạn dùng, giá tham khảo chỉ hiển thị, ghi chú nội bộ, trạng thái) + `customer_package_items` **snapshot** các dòng dịch vụ khi bán (chọn từ catalog hoặc nhập tay custom 4+6, chỉnh trước khi lưu; không đọc lại catalog sau khi bán) + `customer_package_usages` append-only theo từng dòng (lượt tự trừ theo lịch hoàn thành, lượt chỉnh tay, lượt đảo). Số buổi đã dùng của một dòng = tổng lượt của dòng đó; không có cột số buổi ghi tay (G1).
- Tự trừ 1 buổi: handler outbox `appointment.completed` **ghép vào chỗ ghép handler hiện có** (`apps/api/src/platform/queue/worker.module.ts`, `Promise.allSettled`, không đổi payload sự kiện), chạy trong `withTenant`; mỗi lịch hẹn một dịch vụ (G4), khớp dịch vụ của lịch với dòng trong gói, chọn gói còn buổi, còn hạn, cùng khách (+ cơ sở nếu gói gắn cơ sở), hạn gần nhất trước; unique `(tenant_id, appointment_id)` trên lượt tự trừ làm idempotent. Không dòng nào khớp: không làm gì. Đối soát 48 giờ theo tenant như kho (S8-12).
- Nhân viên tạo gói ghi tay, không thu tiền/thanh toán/công nợ (Phase 2). Nhắc gia hạn (A5, G2): nhãn hồ sơ khách và thẻ app **chỉ khi tổng còn lại của gói ≤ 1 buổi**; không nhắc theo hạn ngày; không tự nhắn Zalo/push.

### 10. Cờ tính năng (U12, U14)

- Hai giá trị mới trong `plans.features` (cơ chế như `inventory`, `packages/shared/src/inventory-plan.ts`): `customer_app` (app khách dùng được) và `customer_app_phase2` (màn Phase 2: điểm/hạng/ưu đãi, Đơn hàng, tổng chi tiêu). Super Admin bật bằng đổi gói qua hàm đã duyệt; **mặc định tắt** cho gói của spa thật; seed dev bật cả hai cho tenant demo.
- Trong tenant: `portal_settings.enabled` (Cài đặt › App khách hàng, U14). App chạy khi **cả** gói có `customer_app` **và** tenant bật.

### 11. Quyền mới (permissions.md §7.12)

| Quyền | Phạm vi đề xuất | Mặc định (đã chốt A4, Q-82) | Dùng cho |
| --- | --- | --- | --- |
| `portal.settings` | `branch`, `all` | Chủ sở hữu `all`, Quản lý `branch`, khác tắt | U14 chỉ Chủ sở hữu/Quản lý được cài đặt; phần toàn tenant cần `all`, công bố/liên hệ cơ sở cần scope phủ cơ sở (đề xuất); **chọn sender chỉ Owner**, không cấp cho Manager/custom role |
| `customer.portal_invite` | `assigned`, `branch`, `all` | Chủ sở hữu `all`, Quản lý `branch`, Sale `assigned`, KTV/Bác sỹ tắt | Cấp mã/QR tại quầy và thu hồi phiên khách; không cấp link đăng nhập |
| `customer.package` | `assigned`, `branch`, `all` | Chủ sở hữu `all`, Quản lý `branch`, Sale `assigned`, KTV/Bác sỹ tắt | tạo/sửa/hủy gói, chỉnh tay số buổi; **xem** gói theo `customer.view` |

Chỉ số buổi và đánh dấu nội bộ dùng quyền `customer.clinical.note` (danh mục `docs/plan/permissions.md`). Phạm vi ở bảng đã chốt (A4); sau S15 "phủ khách" theo định nghĩa mới của `customer.view` (A7). Chống leo thang và xóa cache quyền như bất biến 3. Phiên khách không có quyền nhân viên `module.action`; mọi route riêng tư lọc theo account/customer liên kết của phiên.

## Hệ quả

- Thêm một app, một Dockerfile, một service Compose, một route Caddy: `make build-images`, `make web-check`, `make web-build` phải bao cả `apps/customer-web` (S10-01). Cổng `scripts/workflow-stable/verify.sh` chỉ ánh xạ `apps/web/*`, `apps/zalo-gateway/*` sang bộ test workspace (`verify.sh:77`); test thay đổi trong `apps/customer-web` vẫn chạy (khớp `*.test.ts(x)`), nhưng thêm ánh xạ cả workspace là sửa cổng (vùng chủ dự án) — ghi `OWNER-REPORT.md`, không sửa trong phiên cook.
- Một chủ thể mới (`customer`) trong audit và trong guard: mọi PR chạm `modules/portal` là vùng nhạy cảm (tối thiểu R2; migration có GRANT, auth, dữ liệu da là R3).
- `MessagingChannel` giữ hai loại kênh hiện tại; lookup thật/auth khách phải triển khai ở S11, test chỉ qua `FakeChannel`, không gọi Zalo thật. Không bổ sung kênh nhắn tin trong app.
- Hai SW cùng nguồn gốc cần kiểm cả hai thứ tự cài và E2E công khai ở S10; ma trận tích hợp toàn app ở S14. Roadmap/file task S10…S15 đã có tại `sprint-plan.md` và `tasks/`; S15 đóng trước S11 (A9), gồm A16/A17, các báo cáo cũ không thay file task.
- **Rủi ro biết trước (A1):** số dùng chung/đổi chủ hoặc nhân viên nhập sai SĐT làm người xác minh được số thấy hồ sơ cũ, kể cả dữ liệu da sau khi tự bấm đồng ý xem; người cầm điện thoại Zalo gửi mã đọc được mã. Audit và giới hạn gửi mã không xóa hết rủi ro. **V1 không có nhân viên gỡ liên kết**; liên kết sai chỉ sửa qua can thiệp kỹ thuật.
- Lookup ≤ 30/giờ có thể nghẽn đăng ký/reset; cache, hạn mức IP/SĐT/tenant trước gateway, không tra hàng loạt, dừng khi lỗi tăng, mã quầy và trạng thái giao nhận là dự phòng; phải đo trước pilot. Audit/outbox cùng transaction chỉ mang id/enum, không secret/nội dung nhạy cảm.
- Phase 2 (app native, điểm thưởng, bán hàng) gắn vào sau: phiên khách và API `/api/portal` dùng lại được cho app native (đổi cookie sang header token là việc của Phase 2).

### Kỳ vọng kiểm chứng tài liệu (không thêm executable test ở phase này)

| Tình huống | Kỳ vọng cho DB/API tương lai (S11–S14) |
| --- | --- |
| Mã đúng, SĐT đã có hồ sơ | Tự liên kết, không hỏi thêm |
| SĐT không có hồ sơ nhưng Zalo ID trên tài khoản gửi đã có | Liên kết hồ sơ đó và thêm SĐT |
| Chỉ chat Zalo khác, UID tài khoản gửi chưa có nhưng globalId khớp | Liên kết hồ sơ tenant đó, thêm SĐT/UID, không tạo trùng |
| SĐT/UID/globalId trỏ hồ sơ khác nhau | Lỗi trung tính; không cấp phiên, không ghi đè/gộp, nhân viên xử lý theo quyền |
| SĐT lạ hoặc CRM trống | Sau xác minh tạo customer + identity + account |
| Khác cơ sở/tenant | Giữ scope server, 403 khi thiếu quyền, 404 ngoài phạm vi; RLS không đổi |
| Quyền/phiên đã thu hồi | Không phục hồi truy cập; audience khách/nhân viên tách biệt |
| Proof trùng/hết hạn | Một lần, trạng thái kết thúc không đảo lại |
| Sender không sẵn sàng/hết quota | Mã quầy dự phòng, trạng thái giao nhận và "Chưa báo khách" đúng thực tế |
