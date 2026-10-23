# ADM — Super Admin (quản trị nền tảng)

Brief: §4 (Quản trị nền tảng), §1 (thu phí theo số cơ sở) · Phase: 1 · Sprint: S1 (sức khỏe phiên Zalo: S2) · Trạng thái: chờ duyệt · Cập nhật: 2026-10-23

Super Admin là nhân sự của nhà cung cấp phần mềm, không thuộc tenant nào. Truy cập qua host riêng (`PLATFORM_HOST`, cấu hình; dev `admin.spa.localhost`), tài khoản ở bảng toàn hệ thống `platform_admins`, kết nối DB bằng role `spa_platform` (quyết định (b) của chủ dự án ở #24). **Super Admin không đọc dữ liệu khách, tin nhắn hay nhân viên của tenant, không đăng nhập thay user.** Cách đọc chéo tenant ở mức tối thiểu chờ Q-14.

## US-ADM-01: Super Admin đăng nhập

**Là** Super Admin, **tôi muốn** đăng nhập vào trang quản trị riêng, **để** quản lý các tenant.

**Tiêu chí nghiệm thu**
- [ ] Chỉ host `PLATFORM_HOST` có trang và API `/api/platform/*`; gọi `/api/platform/*` từ host của tenant → 404; gọi API tenant từ `PLATFORM_HOST` → 404.
- [ ] Đăng nhập email + mật khẩu (argon2id), giới hạn sai như US-TEN-02; yếu tố thứ hai theo Q-16 (đề xuất TOTP bắt buộc).
- [ ] Phiên riêng (`platform_sessions`), access 15 phút, refresh xoay vòng, cookie riêng của host quản trị; token tenant không dùng được ở đây và ngược lại (khác `aud`, khác khóa ký).
- [ ] Super Admin đầu tiên tạo bằng lệnh CLI chạy trong container (không có API tự đăng ký).

**Ghi chú:** audit vào `platform_audit_logs` (US-AUD-03).
**Ưu tiên:** Must · **Ước lượng:** M

## US-ADM-02: Tạo tenant

**Là** Super Admin, **tôi muốn** tạo một tenant mới cùng cơ sở đầu tiên và chủ sở hữu đầu tiên, **để** spa bắt đầu dùng ngay.

**Tiêu chí nghiệm thu**
- [ ] Nhập: tên spa, slug (`[a-z0-9-]{3,40}`, không trùng, không thuộc danh sách cấm như `admin`, `api`, `www`), gói cước, tên cơ sở đầu tiên, họ tên + SĐT/email chủ sở hữu.
- [ ] Một transaction tạo: `tenants`, `tenant_domains` (`<slug>.<TENANT_ROOT_DOMAIN>`), `subscriptions`, khóa mã hóa tenant, 5 role hệ thống (US-TEN-14), cơ sở đầu, user chủ sở hữu (`invited`, role Chủ sở hữu toàn chuỗi), link kích hoạt; lỗi ở bất kỳ bước nào → không còn gì.
- [ ] Link kích hoạt hiện **một lần** để Super Admin gửi cho chủ spa (Q-15).
- [ ] Tạo xong mở được `http://<slug>.spa.localhost` ở dev; phân giải tenant theo host thấy tenant mới trong ≤ 5 phút (TTL cache S0-09) hoặc ngay nếu cache được xóa.
- [ ] `spa_app` không còn quyền `INSERT/DELETE` trên `tenants` (quyết định #24 (b)); seed và test tạo tenant qua đường của `spa_platform`.

**Ghi chú:** domain gốc `spa-co.shop` (Q-03, chốt 23/10; vẫn là cấu hình, dev `spa.localhost`). Audit US-AUD-03.
**Ưu tiên:** Must · **Ước lượng:** L

## US-ADM-03: Danh sách tenant

**Là** Super Admin, **tôi muốn** xem danh sách tenant với gói, số cơ sở, số user, trạng thái, **để** theo dõi khách hàng của nền tảng.

**Tiêu chí nghiệm thu**
- [ ] Cột: tên, slug, tên miền, gói, số cơ sở đang hoạt động / hạn mức, số user / hạn mức, trạng thái, ngày tạo. Phân trang cursor, tìm theo tên/slug, lọc theo trạng thái/gói.
- [ ] Không cột nào lấy từ bảng khách hàng, tin nhắn, hay thông tin cá nhân nhân viên.
- [ ] Cách đọc chéo tenant theo Q-14; có test khẳng định `spa_platform` không có quyền trên bảng nào ngoài danh sách cho phép.

**Ưu tiên:** Must · **Ước lượng:** M

## US-ADM-04: Gán tên miền

**Là** Super Admin, **tôi muốn** gán tên miền riêng (`tenspa.app.vn`) cho tenant, **để** spa dùng thương hiệu riêng.

**Tiêu chí nghiệm thu**
- [ ] Thêm/gỡ hostname (chuẩn hóa chữ thường, kiểm định dạng như ràng buộc `tenant_domains_hostname_canonical`); trùng với tenant khác → `DOMAIN_TAKEN`.
- [ ] Không gỡ được subdomain mặc định `<slug>.<domain gốc>`.
- [ ] Sau khi gán/gỡ, cache phân giải tenant theo host được xóa ở mọi instance (pub/sub), host bị gỡ trả 404 ngay.
- [ ] Cấp chứng chỉ TLS cho tên miền riêng (Caddy on-demand TLS) **ngoài phạm vi S1** (S8, cần Q-03/Q-04).

**Ưu tiên:** Should · **Ước lượng:** S

## US-ADM-05: Gói cước theo số cơ sở

**Là** Super Admin, **tôi muốn** gán gói cước và hạn mức cho tenant, **để** tính phí theo số cơ sở (brief §1, §4).

**Tiêu chí nghiệm thu**
- [ ] Gói (`plans`, toàn hệ thống) có: mã, tên, số cơ sở tối đa, số user tối đa, tính năng bật theo gói (ví dụ `inventory` = tắt ở Phase 1), ghi chú giá (chỉ hiển thị, không thanh toán).
- [ ] `subscriptions` của tenant: gói, hạn mức thực tế (mặc định theo gói, Super Admin ghi đè được), ngày bắt đầu, ngày hết hạn (tùy chọn).
- [ ] Hạ hạn mức xuống dưới số đang dùng: cho lưu nhưng cảnh báo; tenant không tạo thêm cơ sở/user được cho tới khi về dưới hạn mức (không tự ngừng cơ sở).
- [ ] Chủ sở hữu xem gói và hạn mức của mình (chỉ đọc) trong cài đặt tenant.
- [ ] Danh mục gói và giá thật chờ Q-18; S1 seed một gói "Dùng thử" cấu hình được.

**Ưu tiên:** Must · **Ước lượng:** M

## US-ADM-06: Tạm ngưng và kích hoạt lại tenant

**Là** Super Admin, **tôi muốn** tạm ngưng tenant (ví dụ quá hạn hợp đồng), **để** kiểm soát truy cập mà không xóa dữ liệu.

**Tiêu chí nghiệm thu**
- [ ] Tạm ngưng: nhân viên không đăng nhập được (thông báo chung), mọi phiên hiện có bị từ chối ở request kế tiếp; dữ liệu giữ nguyên.
- [ ] Kích hoạt lại: đăng nhập lại được; phiên cũ không khôi phục.
- [ ] Ảnh hưởng tới listener Zalo và campaign chờ Q-19 (S1 chỉ làm phần đăng nhập/phiên).

**Ưu tiên:** Should · **Ước lượng:** S

## Ngoài phạm vi S1

- Sức khỏe phiên Zalo toàn nền tảng (brief §4): cần `channel_accounts` (S2, module CH) → làm trong S2 với story `US-ADM-07`.
- Xóa tenant và xóa dữ liệu theo yêu cầu (Luật BVDLCN): sau S1.
- Super Admin quản lý Super Admin khác qua giao diện: S1 chỉ có CLI.

## Câu hỏi mở

- Q-03, Q-14, Q-15, Q-16, Q-17, Q-18, Q-19 trong `open-questions.md`.
