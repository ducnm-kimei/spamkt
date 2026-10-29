# TEN — Tenant, cơ sở, nhân viên, đăng nhập, phân quyền

Brief: §4, §5, §13 · Phase: 1 · Sprint: S1 · Trạng thái: chờ duyệt · Cập nhật: 2026-10-23

Quyền và phạm vi theo `permissions.md` (§2 role mặc định, §4 cách tính quyền hiệu lực, §5 quy tắc 403/404). Bảng theo `erd.md`. Mọi thao tác ghi audit theo `AUD-audit-log.md`. Dự án dùng mã `AUD` cho audit log (skill `user-story`), nên đăng nhập và RBAC nằm trong file này.

Quy ước chung cho mọi story dưới đây: đăng nhập và mọi API của tenant chạy trên host của tenant (`<slug>.<domain gốc>` hoặc tên miền riêng, `architecture.md` §4), tenant được xác định từ host **trước** khi xác thực; mọi truy vấn qua `withTenant`. Domain gốc là cấu hình (`TENANT_ROOT_DOMAIN`, dev `spa.localhost`) vì Q-03 còn mở.

## Đăng nhập và phiên

## US-TEN-01: Đăng nhập bằng SĐT hoặc email + mật khẩu

**Là** nhân viên (mọi vai trò §5), **tôi muốn** đăng nhập bằng SĐT hoặc email và mật khẩu trên trang của spa, **để** dùng hệ thống trên điện thoại hoặc máy tính.

**Tiêu chí nghiệm thu**
- [ ] Given tài khoản `active` của tenant A When nhập đúng SĐT (`0912…` hoặc `+84912…` đều được chuẩn hóa về E.164) hoặc email (không phân biệt hoa thường) + mật khẩu trên host của A Then đăng nhập thành công, vào trang chính với cơ sở mặc định.
- [ ] Given cùng thông tin đăng nhập nhưng trên host của tenant B Then báo "Sai thông tin đăng nhập" (tài khoản thuộc tenant, không dùng chéo).
- [ ] Given sai mật khẩu, tài khoản không tồn tại, tài khoản `disabled` hoặc tenant `suspended` Then cùng một thông báo chung, cùng mã lỗi, thời gian phản hồi không lộ tài khoản có tồn tại hay không (băm giả khi không có user).
- [ ] Given tài khoản `invited` (chưa kích hoạt) Then không đăng nhập được bằng mật khẩu; hướng dẫn dùng link kích hoạt (US-TEN-05).
- [ ] Mật khẩu lưu argon2id; tối thiểu 10 ký tự, chặn mật khẩu trùng SĐT/email; không có giới hạn trên dưới 64 ký tự.
- [ ] Không log mật khẩu, token, SĐT đầy đủ (logger redact; có test).

**Ghi chú:** endpoint công khai (`@Public`), có guard same-origin/CSRF (S1-02). Audit `auth.login_succeeded` / `auth.login_failed` (US-AUD-01).
**Ưu tiên:** Must · **Ước lượng:** M

## US-TEN-02: Giới hạn đăng nhập sai

**Là** Chủ sở hữu, **tôi muốn** hệ thống chặn dò mật khẩu, **để** tài khoản nhân viên không bị chiếm.

**Tiêu chí nghiệm thu**
- [ ] Given 5 lần sai liên tiếp cho cùng tài khoản When thử lần 6 Then tài khoản bị khóa tạm 15 phút (lần khóa tiếp theo gấp đôi, tối đa 24h); thông báo vẫn là thông báo chung; audit ghi `reason: locked`.
- [ ] Given một IP gửi quá 20 lần đăng nhập sai trong 10 phút (mọi tài khoản) Then trả 429 kèm `Retry-After`, không chạm DB.
- [ ] Given đăng nhập đúng Then bộ đếm sai của tài khoản về 0.
- [ ] Given tài khoản đang bị khóa tạm When quản lý có `user.manage` trong phạm vi mở khóa Then đăng nhập lại được ngay; audit ghi.
- [ ] Ngưỡng (5 lần, 15 phút, 20/10 phút) là cấu hình, có test dạng bảng.

**Ghi chú:** đếm theo IP trong Redis (key mang `tenant_id`), khóa tài khoản lưu ở `user_credentials` (`erd.md`). Không có bảng `login_attempts` riêng: lịch sử nằm ở audit log.
**Ưu tiên:** Must · **Ước lượng:** S

## US-TEN-03: Phiên đăng nhập, gia hạn tự động, phát hiện token bị lộ

**Là** nhân viên, **tôi muốn** giữ đăng nhập trên PWA mà không phải nhập lại mỗi ngày, **để** nhận push và trả lời khách nhanh.

**Tiêu chí nghiệm thu**
- [ ] Given đăng nhập thành công Then nhận access token JWT hạn 15 phút (chỉ giữ trong bộ nhớ của app) và refresh token trong cookie `HttpOnly; Secure; SameSite=Strict; Path=/api/auth` hạn trượt 30 ngày (tuyệt đối 90 ngày).
- [ ] Given access token hết hạn When app gọi API Then app tự gọi `/api/auth/refresh`, nhận cặp mới; refresh token cũ hết hiệu lực (xoay vòng).
- [ ] Given một refresh token đã dùng rồi bị gửi lại Then **cả phiên** bị thu hồi, mọi thiết bị của phiên đó phải đăng nhập lại; audit ghi `auth.session_revoked` lý do `refresh_reuse`.
- [ ] Given phiên đã bị thu hồi (US-TEN-06/07) When dùng access token còn hạn Then bị từ chối 401 ngay (không chờ hết 15 phút).
- [ ] Đăng xuất: thu hồi phiên hiện tại, xóa cookie; audit `auth.logout`.

**Ghi chú:** bảng `user_sessions` + `refresh_tokens` (lưu hash). Token cookie → bắt buộc guard same-origin/CSRF (S1-02, #147).
**Ưu tiên:** Must · **Ước lượng:** M

## US-TEN-04: OTP tùy chọn khi đăng nhập

**Là** Chủ sở hữu, **tôi muốn** bật thêm bước OTP khi đăng nhập, **để** tăng an toàn cho tài khoản quan trọng.

**Tiêu chí nghiệm thu**
- [ ] Mặc định tenant **tắt** OTP; khi tắt, luồng đăng nhập không có bước OTP và không gọi kênh gửi nào.
- [ ] Given tenant bật OTP When mật khẩu đúng Then chưa cấp phiên; trả `otp_required` + mã thử thách; nhập đúng mã 6 số trong 5 phút Then cấp phiên.
- [ ] Sai mã 5 lần hoặc hết hạn Then thử thách hủy, phải đăng nhập lại; gửi lại mã tối đa 3 lần/15 phút.
- [ ] Mã OTP lưu dạng hash, không log, không trả qua API.
- [ ] Kênh gửi là interface `OtpChannel`; S1 chỉ có bản giả cho test. Kênh thật (SMS/ZNS/email/TOTP) **chờ Q-05**: chưa có kênh thì không bật được OTP (nút bật bị khóa kèm lý do).

**Ghi chú:** quyền `tenant.settings` (all) để bật/tắt; audit `tenant.settings_changed`. Phụ thuộc Q-05.
**Ưu tiên:** Should · **Ước lượng:** M

## US-TEN-05: Kích hoạt tài khoản và đặt lại mật khẩu bằng link một lần

**Là** nhân viên mới (hoặc quên mật khẩu), **tôi muốn** tự đặt mật khẩu qua một link do quản lý gửi, **để** không ai khác biết mật khẩu của tôi.

**Tiêu chí nghiệm thu**
- [ ] Given quản lý tạo nhân viên (US-TEN-11) hoặc bấm "Tạo link đặt lại mật khẩu" Then hệ thống tạo link một lần, hiện **một lần** cho quản lý để copy/gửi tay (qua Zalo, trực tiếp); link hết hạn sau 72h (kích hoạt) hoặc 1h (đặt lại).
- [ ] Given mở link còn hạn When đặt mật khẩu hợp lệ Then tài khoản `active`, link hết hiệu lực, mọi phiên cũ (nếu có) bị thu hồi.
- [ ] Given link đã dùng, hết hạn, hoặc tạo link mới sau đó Then link cũ báo "Link không còn hiệu lực".
- [ ] Token lưu dạng hash; không log; trang link không lộ SĐT/email đầy đủ.

**Ghi chú:** phương án này đề xuất trong Q-15 (chưa có kênh gửi tự động vì Q-05). Quyền `user.manage` trong phạm vi nhân viên đó. Audit `user.activation_link_created`, `user.password_reset_link_created`, `user.password_set`.
**Ưu tiên:** Must · **Ước lượng:** S

## US-TEN-06: Xem thiết bị đăng nhập và đăng xuất từ xa (bản thân)

**Là** nhân viên, **tôi muốn** xem các thiết bị đang đăng nhập và đăng xuất một hoặc tất cả, **để** xử lý khi mất điện thoại.

**Tiêu chí nghiệm thu**
- [ ] Danh sách phiên: thiết bị (từ User-Agent, dạng "iPhone · Safari"), thời điểm đăng nhập, lần dùng cuối, phiên hiện tại được đánh dấu.
- [ ] "Đăng xuất thiết bị này" / "Đăng xuất tất cả thiết bị khác" thu hồi đúng phiên; thiết bị bị thu hồi nhận 401 ở lần gọi kế tiếp.
- [ ] Đổi mật khẩu thì mọi phiên khác bị thu hồi.

**Ghi chú:** không cần quyền riêng (`own`). Audit `auth.session_revoked`. Subscription Web Push của phiên bị thu hồi sẽ xóa khi làm PUSH (S3) — ghi chỗ nối.
**Ưu tiên:** Must · **Ước lượng:** S

## US-TEN-07: Khóa tài khoản và đăng xuất từ xa nhân viên nghỉ việc

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** khóa tài khoản và đăng xuất mọi thiết bị của nhân viên nghỉ việc, **để** họ không còn xem được khách của spa.

**Tiêu chí nghiệm thu**
- [ ] Given Quản lý cơ sở A, nhân viên X chỉ có role ở A When bấm "Khóa tài khoản" Then X `disabled`, mọi phiên của X bị thu hồi, cache quyền của X bị xóa; X nhận 401 ở lần gọi kế tiếp.
- [ ] Given X có role ở cả A và B (Quản lý chỉ quản A) Then Quản lý chỉ gỡ được role ở A; nút "Khóa tài khoản" không có (đối tượng không nằm trọn trong phạm vi nên API trả 404 `NOT_FOUND` cho thao tác khóa, theo `permissions.md` §4.3, §5); Chủ sở hữu khóa được.
- [ ] Given X là chủ sở hữu cuối cùng Then không khóa được (`LAST_OWNER`).
- [ ] Quản lý xem và thu hồi từng phiên của nhân viên trong phạm vi.
- [ ] Mở khóa: tài khoản về `active` nhưng không khôi phục phiên cũ.

**Ghi chú:** quyền `user.manage`; "trong phạm vi" = mọi cơ sở của X nằm trong phạm vi `user.manage` của người thao tác (`permissions.md` §4.3). Audit `user.disabled`, `user.enabled`, `auth.session_revoked`.
**Ưu tiên:** Must · **Ước lượng:** S

## Tenant và cơ sở

## US-TEN-08: Hồ sơ tenant

**Là** Chủ sở hữu, **tôi muốn** sửa tên hiển thị, logo và màu chủ đạo của spa, **để** nhân viên và khách thấy đúng thương hiệu.

**Tiêu chí nghiệm thu**
- [ ] Sửa tên hiển thị (1–120 ký tự), màu chủ đạo (chọn từ bảng màu có sẵn, đủ tương phản), logo (PNG/JPEG/WebP ≤ 1 MB, lưu S3 key `tenants/<tenant_id>/branding/…`).
- [ ] Người không có `tenant.settings` gọi API sửa → 403; xem tên/logo thì mọi nhân viên đã đăng nhập đều được.
- [ ] Slug và tên miền chỉ Super Admin đổi (US-ADM-04); trang này hiển thị chỉ đọc.

**Ghi chú:** audit `tenant.settings_changed` (đã có trong danh mục audit). Mẫu form đặt lịch, danh mục dịch vụ, giờ mở cửa thuộc BKG (S4).
**Ưu tiên:** Should (logo, màu: Could) · **Ước lượng:** S

## US-TEN-09: Quản lý cơ sở trong hạn mức gói

**Là** Chủ sở hữu, **tôi muốn** tạo, sửa, ngừng hoạt động cơ sở, **để** phản ánh chuỗi spa thật.

**Tiêu chí nghiệm thu**
- [ ] Tạo cơ sở: tên (bắt buộc, duy nhất trong tenant), địa chỉ, SĐT cơ sở. Khi số cơ sở `active` đã bằng hạn mức của gói Then từ chối `BRANCH_QUOTA_EXCEEDED` kèm hướng dẫn liên hệ nhà cung cấp.
- [ ] Ngừng hoạt động cơ sở: không xóa dữ liệu; cơ sở `archived` không còn trong bộ chọn cơ sở, không tính vào hạn mức; role gán ở cơ sở đó hết hiệu lực.
- [ ] Không ngừng được cơ sở cuối cùng đang hoạt động.
- [ ] Quản lý (scope `branch`) xem được cơ sở mình được gán; không tạo/ngừng được (403).

**Ghi chú:** quyền `tenant.settings` (all) để tạo/sửa/ngừng. Giờ mở cửa, số giường thuộc BKG/SHF. Audit `branch.created`, `branch.updated`, `branch.archived`.
**Ưu tiên:** Must · **Ước lượng:** S

## US-TEN-10: Bộ chọn cơ sở

**Là** nhân viên làm ở nhiều cơ sở, **tôi muốn** chọn cơ sở đang làm việc, **để** danh sách và thao tác tập trung vào cơ sở đó.

**Tiêu chí nghiệm thu**
- [ ] Bộ chọn chỉ liệt kê cơ sở `active` mà tôi có role (hoặc mọi cơ sở nếu tôi có role toàn tenant); có mục "Tất cả cơ sở" khi tôi có ≥ 2 cơ sở.
- [ ] Đổi cơ sở không cần đăng nhập lại; lựa chọn được nhớ trên thiết bị.
- [ ] Bộ chọn chỉ là **bộ lọc hiển thị**: không mở rộng hay thu hẹp quyền ở server (`permissions.md` §4.2).

**Ưu tiên:** Must · **Ước lượng:** S

## Nhân viên

## US-TEN-11: Tạo nhân viên và gán role theo cơ sở

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** tạo tài khoản nhân viên với role ở từng cơ sở, **để** họ làm việc đúng phạm vi (ví dụ Quản lý ở A, Sale ở B).

**Tiêu chí nghiệm thu**
- [ ] Nhập họ tên, SĐT và/hoặc email (ít nhất một; duy nhất trong tenant), ít nhất một cặp (cơ sở hoặc "Toàn chuỗi", role). Tạo xong hiện link kích hoạt (US-TEN-05).
- [ ] Khi số user `active` + `invited` đã bằng hạn mức gói Then từ chối `USER_QUOTA_EXCEEDED`.
- [ ] Quản lý cơ sở A chỉ chọn được cơ sở A và chỉ chọn được role có quyền + phạm vi không vượt quyền của mình tại A (chống leo thang, US-TEN-15). Gửi role vượt quyền qua API → 403 `ROLE_ESCALATION`.
- [ ] Gán role "Chủ sở hữu" chỉ Chủ sở hữu làm được và chỉ ở mức "Toàn chuỗi".
- [ ] SĐT/email trùng trong tenant → `USER_IDENTIFIER_TAKEN` (không lộ ở tenant khác: unique theo tenant).

**Ghi chú:** quyền `user.manage`. Audit `user.created`, `user_role.assigned`. Xóa cache quyền của user khi gán/gỡ role.
**Ưu tiên:** Must · **Ước lượng:** M

## US-TEN-12: Danh sách và chi tiết nhân viên

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** xem danh sách nhân viên theo cơ sở và role, **để** biết ai làm gì ở đâu.

**Tiêu chí nghiệm thu**
- [ ] Danh sách phân trang cursor (mặc định 50), lọc theo cơ sở, role, trạng thái (`invited`/`active`/`disabled`), tìm theo tên/SĐT/email.
- [ ] Quản lý (scope `branch`) chỉ thấy nhân viên có ít nhất một role ở cơ sở mình được gán; mở chi tiết nhân viên ngoài phạm vi → 404.
- [ ] Chi tiết: thông tin, các cặp cơ sở–role, trạng thái, lần đăng nhập cuối, danh sách phiên (US-TEN-07). Role ở cơ sở ngoài phạm vi của người xem hiện "Cơ sở khác" (không lộ tên role) — Chủ sở hữu thấy đủ.
- [ ] Nhân viên không có `user.manage` vẫn xem được hồ sơ của chính mình.

**Ghi chú:** quyền `user.manage` (đọc + ghi; brief chưa tách quyền xem). SĐT nhân viên hiển thị đầy đủ cho người có `user.manage` (quy tắc che SĐT áp cho khách hàng, `customer.phone.full`).
**Ưu tiên:** Must · **Ước lượng:** S

## US-TEN-13: Sửa role theo cơ sở, luôn còn chủ sở hữu

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** đổi role của nhân viên ở từng cơ sở, **để** phản ánh thay đổi công việc.

**Tiêu chí nghiệm thu**
- [ ] Thêm/gỡ/đổi cặp cơ sở–role trong phạm vi của mình; chống leo thang như US-TEN-11; mỗi user tối đa một role mỗi cơ sở (cộng tối đa một role "Toàn chuỗi").
- [ ] Không sửa được nhân viên có quyền lớn hơn mình ở cơ sở đó (Quản lý không đổi role của Chủ sở hữu) → 403.
- [ ] Gỡ role Chủ sở hữu của chủ sở hữu cuối cùng, hoặc khóa người đó → từ chối `LAST_OWNER`; kiểm trong transaction có khóa hàng (hai yêu cầu đồng thời không làm tenant mất hết chủ sở hữu — có test đồng thời).
- [ ] Sau khi lưu, quyền mới có hiệu lực ở request kế tiếp của nhân viên (US-TEN-17).

**Ghi chú:** gán role có sẵn chỉ cần `user.manage`; `role.manage` dùng để tạo/sửa role (US-TEN-15). Audit `user_role.assigned`, `user_role.revoked`.
**Ưu tiên:** Must · **Ước lượng:** M

## Role và quyền

## US-TEN-14: Danh mục quyền và role hệ thống cho tenant mới

**Là** Chủ sở hữu, **tôi muốn** tenant mới có sẵn 5 role theo brief §5, **để** dùng ngay không phải cấu hình.

**Tiêu chí nghiệm thu**
- [ ] Tenant mới có role hệ thống: Chủ sở hữu, Quản lý, Bác sỹ, Sale, KTV với quyền + phạm vi đúng bảng `permissions.md` §2 (test so khớp từng ô).
- [ ] Danh mục quyền lấy từ `packages/shared/src/permissions.ts`; API trả danh mục kèm nhóm module, cờ `sensitive`, `ownerOnly`, `phase`; quyền Phase 2 (`inventory.*`) hiện nhưng khóa "chưa có trong gói".
- [ ] Role hệ thống không xóa được; sửa được hay không theo P-01 (đề xuất: chỉ đọc, nhân bản để chỉnh).

**Ghi chú:** template role mặc định đặt ở `packages/shared` (dữ liệu), seed vào tenant lúc tạo (US-ADM-02).
**Ưu tiên:** Must · **Ước lượng:** S

## US-TEN-15: Custom role và chống leo thang quyền

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** nhân bản một role rồi tích chọn quyền + phạm vi (ví dụ "Lễ tân", "CSKH online"), **để** khớp cách vận hành của spa.

**Tiêu chí nghiệm thu**
- [ ] Ma trận: mỗi dòng một quyền, chọn "Không" hoặc một phạm vi `own`/`assigned`/`branch`/`all` trong số phạm vi quyền đó hỗ trợ.
- [ ] Người tạo/sửa role chỉ chọn được quyền và phạm vi **không lớn hơn** quyền hiệu lực của chính mình (so từng quyền theo `own < assigned < branch < all`); vượt → 403 `ROLE_ESCALATION` kèm danh sách quyền vượt; có test dạng bảng.
- [ ] Sửa role đang gán cho nhân viên: chỉ được khi người sửa có đủ quyền trên **mọi** nhân viên đang mang role đó (nếu không → 403); quyền mới áp ngay cho họ.
- [ ] Xóa custom role đang được gán → từ chối `ROLE_IN_USE` (phải gỡ gán trước).
- [ ] Tên role duy nhất trong tenant; sửa đồng thời dùng khóa lạc quan `version` (`409 VERSION_CONFLICT`).

**Ghi chú:** quyền `role.manage`. Audit `role.created|updated|deleted` (trước/sau là danh sách quyền). Role do Quản lý tạo dùng được ở mọi cơ sở nhưng Quản lý chỉ gán ở cơ sở mình.
**Ưu tiên:** Must · **Ước lượng:** M

## US-TEN-16: Bảo vệ role Chủ sở hữu, quyền Zalo và quyền nhạy cảm

**Là** Chủ sở hữu, **tôi muốn** những quyền quan trọng không thể bị trao nhầm, **để** dữ liệu khách và tài khoản Zalo của spa an toàn.

**Tiêu chí nghiệm thu**
- [ ] Role "Chủ sở hữu" không sửa, không xóa, không nhân bản được (API → 403 `SYSTEM_ROLE_IMMUTABLE`).
- [ ] `channel.connect` không xuất hiện trong ma trận custom role; gửi qua API → 422 (zod `customRoleGrantSchema`) và guard vẫn từ chối nếu lọt.
- [ ] Quyền nhạy cảm (`customer.export`, `customer.phone.full`, `conversation.delete`, `customer.clinical.*`) có nhãn "Nhạy cảm", nhóm riêng; mặc định tắt ở role Sale/KTV (trừ ô `permissions.md` §2 ghi khác); bật cần xác nhận lần hai trong giao diện.

**Ưu tiên:** Must · **Ước lượng:** S

## US-TEN-17: Đổi quyền có hiệu lực ngay

**Là** Chủ sở hữu, **tôi muốn** khi tôi gỡ quyền của ai đó thì họ mất quyền ngay, **để** không có khoảng hở.

**Tiêu chí nghiệm thu**
- [ ] Given nhân viên đang đăng nhập When role của họ bị sửa, gỡ, hoặc tài khoản bị khóa Then request kế tiếp của họ (sau khi transaction commit) dùng quyền mới; không có khoảng chờ TTL cache.
- [ ] Redis không truy cập được Then guard đọc quyền từ DB (chậm hơn nhưng đúng), không dùng cache cũ.
- [ ] Có test: sửa role → request ngay sau đó bị 403/404 đúng.

**Ghi chú:** cache `perm:<tenant>:<user>` theo `tenant-data`; cách vô hiệu hóa ở S1-08. Kết nối Socket.IO (S2) phải tính lại phòng khi quyền đổi — ghi chỗ nối.
**Ưu tiên:** Must · **Ước lượng:** S

## US-TEN-18: Kiểm quyền ở server, 403 và 404

**Là** Chủ sở hữu, **tôi muốn** chắc chắn nhân viên không xem hay sửa được gì ngoài quyền và phạm vi của họ, kể cả khi gọi API trực tiếp, **để** dữ liệu khách không rò.

**Tiêu chí nghiệm thu**
- [ ] Mọi route API khai báo quyền (`@RequirePermission`) hoặc được đánh dấu tường minh `@Public` / `@Authenticated` (chỉ cần đăng nhập) / `@Platform`; route không khai báo làm test đỏ.
- [ ] Thiếu quyền chức năng → 403 `PERMISSION_DENIED`; có quyền nhưng bản ghi ngoài phạm vi hoặc thuộc tenant khác → 404 `NOT_FOUND` (cùng thân lỗi với bản ghi không tồn tại).
- [ ] Danh sách chỉ chứa bản ghi trong phạm vi; tổng số đếm cũng theo phạm vi.
- [ ] Bộ test phân quyền S1 (S1-20) đạt: đây là cổng qua giai đoạn 1 (brief §14).

**Ưu tiên:** Must · **Ước lượng:** M

## Câu hỏi mở

- Q-05 (kênh OTP), Q-15 (cấp/đặt lại mật khẩu khi chưa có kênh gửi): `open-questions.md`.
- P-01 (sửa role hệ thống), P-02 (quyền `audit.view`): `permissions.md` §9.
