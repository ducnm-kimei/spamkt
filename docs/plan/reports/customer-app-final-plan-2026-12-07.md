# App khách hàng — plan cuối (07/12/2026)

Nguồn: [quyết định thống nhất U1–U16](../decisions/2026-12-07-customer-app-unified.md) (thắng khi mâu thuẫn) + bộ plan nền S10 đã soạn 05–06/12 trong worktree `docs/s10-customer-app-plan` (ADR 0002, `tasks/S10.md` 24 task, story US-KH-01…20, ERD §18, permissions §7.12, wireframe). Báo cáo này chốt **phần giữ, phần sửa, phần bỏ** và cắt thành sprint chạy được. Chưa phải file task cho runner.

## 1. Kết luận kiểm tra

Bộ S10 nền dùng lại được khoảng hai phần ba: workspace `apps/customer-web` + `/khach/` + hai service worker cùng nguồn gốc, công bố tường minh, đặt lịch có hold riêng, dữ liệu da + consent + audit actor `customer`, gói liệu trình tự trừ, push khách, cờ gói. Ba chỗ **phải sửa** vì quyết định mới thay quyết định cũ, và một chỗ **phải bỏ**.

### Sửa

| Phần nền | Đổi thành | Ảnh hưởng task |
| --- | --- | --- |
| D3/D4: link đăng nhập một lần qua Zalo, chỉ khi SĐT đã có hội thoại với cơ sở; nhân viên "Gửi link app"/QR | **SĐT + mật khẩu** hằng ngày. Đăng ký/quên mật khẩu: mã 6 số gửi qua **account Zalo chuyên dụng** tra theo SĐT, không cần hội thoại trước. Quầy: nhân viên cấp mã thay link | S10-03 (bảng), S10-06, S10-15, S10-16 làm lại |
| D3: khách SĐT lạ không tự tạo | Số chưa có trong CRM: **tạo khách mới luôn** sau khi mã đúng. Số có trong CRM: khách nhập họ tên + ngày sinh, khớp thì **tự liên kết** (kể cả dữ liệu da, nhưng vẫn cần consent trong app) | S10-06, S10-08 |
| Thông báo lịch: tin Zalo chỉ khi có hội thoại; không có thì `customer_not_notified` | Account chuyên dụng gửi thông báo lịch (duyệt, từ chối, đề xuất giờ, nhắc) cho cả khách chưa có hội thoại; không gửi được thì nhãn "Chưa báo khách" + push + trạng thái trong app | S10-09, S10-11 |
| Q-81 khách tự hủy lịch đã xác nhận (đề xuất nền) | **Mặc định theo C4: khách không tự hủy**; chỉ xem, chấp nhận đề xuất giờ, và nút liên hệ spa. Chưa được chủ dự án xác nhận lại trong 07/12: nếu muốn tự hủy thì bật bằng `cancel_min_hours` ở task sau | S10-09, S10-21 |

### Bỏ

| Bỏ | Lý do |
| --- | --- |
| Kênh `app` trong `MessagingChannel`, chat trong app (S10-10, S10-22), polling tin, Q-79, Q-80 | Chủ dự án 07/12: khách nhắn qua Zalo. `CHANNEL_KINDS` không đổi; app chỉ có nút gọi/mở Zalo cơ sở |
| Push "spa trả lời tin" | Hệ quả của việc bỏ chat |
| Tính năng gỡ liên kết hồ sơ | Chủ dự án 07/12: chưa cần |

### Phát hiện trong code (đối chiếu `5417f66e`)

- `customers.birth_date` có sẵn (`apps/api/src/db/schema/index.ts:1518`): bước xác nhận bằng ngày sinh làm được ngay; hồ sơ không có ngày sinh thì chỉ so họ tên và **không** tự liên kết dữ liệu da (chặn an toàn, ghi vào ADR).
- `apps/zalo-gateway/src/channel/zca-adapter.ts:209`: `findUser` vẫn `unsupported`. Hàng đợi đã có làn `lookup` với cửa sổ giờ riêng (`send-queue.ts:47,86`). **Thiếu một task tích tụ gateway/core cho tra SĐT** (hiện không task S10 nền nào có): đây là phần rủi ro nhất của luồng đăng ký.
- Mẫu mật khẩu: `user_credentials` + trigger `password_changed_at` (`schema/index.ts:421`): dùng làm mẫu cho `customer_credentials`, tách bảng khỏi nhân viên.
- Hạn mức `findUser` ≤ 10/giờ (ADR 0001) là trần cứng cho số đăng ký/quên mật khẩu mỗi giờ mỗi account.

## 2. Thiết kế đăng ký, đăng nhập, liên kết (thay mục 3 của ADR 0002)

1. **Bước SĐT** (`POST /api/portal/auth/start`, `{phone, purpose: register|reset}`): chuẩn hóa SĐT; **luôn trả 202 cùng một thân** cho mọi số (không lộ có trong CRM, có tài khoản hay không, tìm thấy Zalo hay không). Rate limit theo SĐT/IP/tenant (HMAC, mẫu `public-booking-limiter.ts`).
2. **Gửi mã** (nền, qua hàng đợi gửi): server chọn account gửi = `portal_settings.sender_channel_account_id` (account Zalo cá nhân `active` do Chủ sở hữu đặt trong Cài đặt › App khách hàng; không tự tạo account thứ hai). Với `reset`, SĐT đích lấy từ tài khoản ở server. `lookup(phone)` → UID **gắn `channel_account_id`** (không chép giữa account, Q-07) → tin `origin='system'` ưu tiên `lookup`/`reminder` thấp hơn chat tay. Lưu **digest** của mã (không lưu mã), hạn 5 phút, tối đa 5 lần nhập sai/mã, gửi lại 60 giây. Mã không vào log, audit, lịch sử/xem trước hội thoại, payload outbox.
3. **Nhập mã** (`/verify`): đúng mới cấp `verification_ticket` ngắn hạn, một lần, gắn SĐT + mục đích.
4. **Đăng ký**: ticket → form (họ tên, ngày sinh, mật khẩu, đồng ý điều khoản). Server:
   - SĐT không có trong CRM → tạo `customers` mới (nguồn `customer_app`) + `customer_identities` + tài khoản;
   - SĐT có trong CRM → so họ tên + ngày sinh nhập vào với hồ sơ (chuẩn hóa dấu/hoa thường); khớp → liên kết `customer_id`; sai → tạo tài khoản **chưa liên kết**, không nói sai ở trường nào, khách thấy chỉ phần công khai + đặt lịch (đặt lịch tạo/ghép khách qua quy trình lễ tân hiện có);
   - hạn chế đoán: tối đa 5 lần/ngày/tài khoản, rồi khóa liên kết 24 giờ.
5. **Quên mật khẩu**: `reset` → mã → form mật khẩu mới → thu hồi mọi phiên cũ (vĩnh viễn, như `user_sessions`).
6. **Đăng nhập hằng ngày**: SĐT + mật khẩu (argon2id như nhân viên), phản hồi lỗi thống nhất, khóa tăng dần; phiên 90 ngày, cookie `spa_portal` `HttpOnly`/`Secure`/`Path=/api/portal`, tách guard nhân viên.
7. **Dự phòng quầy**: nhân viên có `customer.portal_invite` bấm "Cấp mã" trong hồ sơ khách → mã dùng một lần 15 phút (hoặc QR) thay bước Zalo. Audit actor user, không ghi mã.
8. **Dữ liệu da**: liên kết tự động **không** mở dữ liệu da; vẫn cần `consents.portal_clinical_view` + `clinical_data` `granted`, audit mỗi lần xem (bất biến 7).

## 3. Màn hình (theo mockup, bỏ Tin nhắn)

- **Chưa đăng nhập:** Trang chủ (spa, cơ sở/dịch vụ công bố, liên hệ, lời mời cài), Cơ sở, Dịch vụ, Đăng nhập/Đăng ký.
- **Đã đăng nhập (4 tab):** Trang chủ (lịch sắp tới; thẻ điểm ẩn khi cờ Phase 2 tắt), Liệu trình (+ chi tiết, ảnh trước/sau sau consent), Lịch hẹn (hoặc Đơn hàng khi cờ bật), **Tài khoản** (thay Tin nhắn: thông tin cơ bản, đổi mật khẩu, bật/tắt thông báo, đăng xuất, nút gọi/Zalo spa).
- Đặt lịch: chọn cơ sở/dịch vụ/giờ khi chưa đăng nhập → đăng nhập → kiểm lại → giữ chỗ 15 phút → gửi duyệt → trạng thái. Link `/dat-lich/<token>` cũ giữ nguyên.
- Cài đặt nhân viên: Cài đặt › App khách hàng (bật/tắt, thương hiệu, công bố, **chọn account Zalo gửi mã/thông báo**, hiện giá), hồ sơ khách (cấp mã, đăng xuất khách, gói, chỉ số buổi).

## 4. Sprint và task (cắt lại từ S10 nền)

Giữ ID S10-xx của nền khi task không đổi nội dung; task mới đánh dấu **mới**, task làm lại đánh dấu **sửa**. Đổi số sprint theo trình tự: mỗi sprint ≤ 8 task, mỗi task ≤ 3 PR (`agent-workflow.md` §2a). Điều kiện bắt đầu chung: S8 đã đóng (cổng sprint xanh); S9 không chặn. Theo U16, lập kế hoạch ngay, code theo lịch chủ dự án và worktree/Compose riêng.

### Sprint S10 — Nền, công khai, PWA, quản trị (7 task)

| ID | Task | Phụ thuộc | Rủi ro |
| --- | --- | --- | --- |
| S10-01 | Workspace `apps/customer-web`, Caddy `/khach/`, hai SW cùng nguồn gốc, wiring lint/build/image/test | S8-18 | R3 |
| S10-02 | Quyền mới (`portal.settings`, `customer.portal_invite`, `customer.package`), cờ gói `customer_app`/`customer_app_phase2`, actor `customer` trong audit | S10-01 | R3 |
| S10-03a **sửa** | Schema portal: `portal_settings` (+ `sender_channel_account_id`), `portal_branches`, `portal_services` | S10-02 | R3 |
| S10-04 | Gate portal, API cài đặt/công bố, public catalog/manifest/slots | S10-03a | R2 |
| S10-05 | UI công khai + màn Cài đặt App khách hàng + manifest + lời mời cài (Chromium, iPhone, trình duyệt Zalo) | S10-04 | R2 |
| S10-25 **mới** | Ảnh khách/staff (390/1280, sáng/tối) cho nhóm công khai và cài đặt | S10-05 | R1 |
| S10-26 **mới** | E2E: công khai không đăng nhập, deep link, hai SW cùng nguồn, tenant tắt/tạm ngưng, `spaId` không ghi đè | S10-05 | R2 |

Cổng sprint S10: `make test` đủ, `build-images`, `e2e` công khai.

### Sprint S11 — Tài khoản, xác minh Zalo, liên kết CRM (8 task)

| ID | Task | Phụ thuộc | Rủi ro |
| --- | --- | --- | --- |
| S11-01 **mới** | Gateway/core: `findUser` thật theo `MessagingChannel`, làn `lookup` ≤ 10/giờ, cache kết quả theo SĐT + `channel_account_id`, lỗi: không tìm thấy/chặn/hết hạn mức/mất kết nối; `FakeChannel` có lookup | S10-02 | R3 (zalo-reviewer) |
| S11-02 **sửa** | Schema: `customer_accounts`, `customer_credentials`, `customer_verification_codes` (digest, hạn, đếm sai), `customer_sessions`, trigger thu hồi vĩnh viễn; bỏ `customer_login_links` | S10-03a | R3 |
| S11-03 **sửa** | API `auth/start|verify|register|login|reset|logout`, phản hồi trung tính, rate limit, guard phiên khách tách guard nhân viên | S11-02 | R3 |
| S11-04 **mới** | Gửi mã qua hàng đợi từ account chuyên dụng, bảo vệ mã khỏi log/audit/lịch sử hội thoại/outbox, nhận echo không lưu mã | S11-01, S11-03 | R3 |
| S11-05 **mới** | Liên kết CRM: khớp họ tên + ngày sinh, tạo khách mới khi số lạ, thiếu ngày sinh → không liên kết, giới hạn đoán, audit | S11-03 | R3 |
| S11-06 **sửa** (cũ S10-15/16) | Nhân viên: cấp mã tại quầy/QR, đăng xuất khách, trạng thái dùng app trong hồ sơ khách; gộp khách thu hồi phiên | S11-03 | R3 |
| S11-07 **sửa** | UI đăng nhập/đăng ký/quên mật khẩu/Tài khoản, trạng thái: chờ mã, không nhận được, hết hạn, sai quá nhiều, tiếp tục bản nháp đặt lịch | S11-03, S11-05 | R2 |
| S11-08 **mới** | Test âm: tenant khác, khách khác cùng tenant, số đổi chủ (ghi rủi ro), mã dùng lại/hết hạn/xem trước link, không lộ mã trong API/log; smoke Zalo giả (`make smoke-zalo` mở rộng) | S11-04..07 | R3 |

### Sprint S12 — Đặt lịch, thông báo, push (6 task)

| ID | Task | Phụ thuộc | Rủi ro |
| --- | --- | --- | --- |
| S12-01 (S10-09) **sửa** | API booking khách: hold `portal` gắn `customer_id`, `appointments.source=customer_app`, tối đa 3 pending, xem trạng thái, chấp nhận đề xuất giờ; **không tự hủy** (C4) | S11-03 | R3 |
| S12-02 **mới** | Thông báo lịch qua account chuyên dụng (duyệt/từ chối/đề xuất giờ/nhắc), nhãn "Chưa báo khách" cho manager, chống gửi trùng | S12-01, S11-04 | R3 |
| S12-03 (S10-11) **sửa** | Push khách: bảng đăng ký gắn phiên khách, chế độ riêng tư, chỉ tới đúng khách; bỏ "spa trả lời tin" | S12-01 | R3 |
| S12-04 (S10-21) | UI đặt lịch + Lịch hẹn (hold, retry, đề xuất giờ, trạng thái, liên hệ spa) | S12-01 | R2 |
| S12-05 **mới** | UI xin quyền thông báo (sau cài PWA hoặc khi khách bật), cài đặt thông báo | S12-03 | R2 |
| S12-06 **mới** | E2E: khách đặt → manager thấy một lịch → duyệt/đề xuất → khách thấy + Zalo + push; tranh suất cuối chỉ một thắng; retry không nhân bản; hồi quy token flow cũ | S12-02..05 | R3 |

### Sprint S13 — Liệu trình, dữ liệu da, trang chủ (7 task)

| ID | Task | Phụ thuộc | Rủi ro |
| --- | --- | --- | --- |
| S13-01 (S10-07) | API gói liệu trình, sổ lượt append-only, tự trừ qua `appointment.completed`, đối soát 48 giờ | S11-03 | R3 |
| S13-02 (S10-17) | CRM: tạo/sửa/hủy gói, chỉnh/đảo lượt, nhãn gia hạn (≤ 1 buổi hoặc ≤ 14 ngày) | S13-01 | R1 |
| S13-03 (S10-18) | API + CRM: chỉ số buổi, visibility ghi chú/ảnh "nội bộ", gắn lịch | S11-03 | R3 |
| S13-04 (S10-08) | API khách: consent xem da, projection lâm sàng, audit `customer.clinical_viewed`, URL ảnh ký 300 giây | S13-01, S13-03 | R3 (tenant + security) |
| S13-05 (S10-20) | API + UI khách: gói, tiến độ, timeline không clinical | S13-01 | R2 |
| S13-06 (S10-19) | UI consent, dữ liệu da, trình xem ảnh | S13-04, S13-05 | R2 |
| S13-07 (S10-12) **sửa** | Trang chủ đăng nhập, Tài khoản, khung Phase 2 sau cờ (thẻ điểm, Đơn hàng ẩn) | S12-04, S13-06 | R2 |

### Sprint S14 — Tích hợp, UAT, bật pilot (4 task)

| ID | Task | Phụ thuộc | Rủi ro |
| --- | --- | --- | --- |
| S14-01 (S10-14) | Ghép route/image khách vào deployment production (S9) | S10-01, S13-07 | R3 |
| S14-02 (S10-23) | Soát ảnh đầy đủ khách + nhân viên, khớp mockup | S13-07 | R1 |
| S14-03 (S10-13) | Ma trận isolation/rbac/integration/E2E toàn app; cổng sprint nặng | S14-01, S14-02 | R3 |
| S14-04 (S10-24) | UAT thiết bị thật (Android Chrome, iPhone Safari standalone, link mở từ Zalo), bàn giao, cổng bật pilot (cờ tenant mặc định tắt) | S14-03 | R2 |

Tổng 32 task, bốn sprint trước pilot; S10 và S11 chạy được song song sau khi S10-02 xong (S11-01 chỉ cần S10-02). Tối đa `COOK2_MAX_PARALLEL` (3) luồng.

## 5. Rủi ro và cách giảm

| Rủi ro | Cách giảm |
| --- | --- |
| `findUser` ≤ 10/giờ làm nghẽn đăng ký giờ cao điểm | Cache theo SĐT + account; hàng đợi `lookup` riêng; báo "thử lại sau" và mã tại quầy; đo trong UAT (Q-07, Q-49) |
| `findUser`/gửi cho người lạ làm Zalo spa bị khóa | Giới hạn theo IP/SĐT trước khi tới gateway; chỉ gửi khi yêu cầu qua rate limit; không tra hàng loạt; trần giờ/ngày; tự dừng khi tỉ lệ lỗi tăng; spa ghi nhận trước pilot |
| Đoán SĐT để chiếm hồ sơ | Phải có mã qua Zalo của đúng số + khớp họ tên + ngày sinh; giới hạn 5 lần/ngày; dữ liệu da cần consent riêng |
| Số đổi chủ/dùng chung liên kết nhầm hồ sơ | Chưa có gỡ liên kết (chủ dự án 07/12); ghi rủi ro vào ADR; xem xét sau pilot |
| Hai SW cùng nguồn gốc | Test đủ hai thứ tự cài (S10-01), e2e (S10-26) |
| Lệch thương hiệu/dữ liệu giữa tenant | Test hai thương hiệu trên một build; `spaId` không ghi đè |
| Chồng chéo với S8/S9 (file dùng chung: journal migration, `openapi.json`, schema index) | Một chủ tích hợp file dùng chung; migration tuần tự; đánh số theo `origin/dev` ngay trước khi viết |

## 6. Việc cần làm để chạy

1. Chốt/commit bộ plan nền trong worktree `docs/s10-customer-app-plan` (phiên khác đang giữ; **chưa xác nhận đã xong**) rồi áp các sửa/bỏ ở mục 1 vào ADR 0002, `tasks/S10.md`, ERD §18, permissions §7.12, story, wireframe; tách S11/S12/S13/S14 thành file task. Việc này giao cho OpenCode qua `make workflow-stable-ocfull` với một task thiết kế (như S8-01), PR docs vào `dev`.
2. Câu hỏi sản phẩm còn lại: **khách tự hủy lịch** (mặc định không, theo C4). Mọi câu khác theo "phương án an toàn hơn".
3. `make workflow-stable-oc T=S10` (đề nghị dùng `ocfull` cho giai đoạn thiết kế, `oc` cho code vì reviewer độc lập kém hơn khi cùng model).
