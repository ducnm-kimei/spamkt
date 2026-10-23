# AUD — Audit log

Brief: §5 (quy tắc custom role 5), §13 · Phase: 1 · Sprint: S1 (phần đăng nhập, quyền, nhân viên, Super Admin) · Trạng thái: chờ duyệt · Cập nhật: 2026-10-23

Hạ tầng đã có từ S0-07: `audit_logs` (phân vùng tháng, append-only), `AuditWriter.record(tx, entry)` ghi qua outbox cùng transaction, danh mục hành động đóng ở `apps/api/src/modules/audit/audit-entry.ts` (chỉ lưu id và mã, không lưu nội dung nghiệp vụ). S1 thêm hành động mới vào danh mục đó, mỗi task thêm hành động của chính nó.

## US-AUD-01: Ghi log đăng nhập và phiên

**Là** Chủ sở hữu, **tôi muốn** mọi lần đăng nhập, đăng xuất, thu hồi phiên được ghi lại, **để** điều tra khi tài khoản bị lạm dụng.

**Tiêu chí nghiệm thu**
- [ ] Đăng nhập thành công → `auth.login_succeeded` (user, IP, loại thiết bị, request id); thất bại → `auth.login_failed` với `reason` ∈ `invalid_credentials|locked|disabled|unknown_user|otp_failed`, actor `anonymous`, không lưu SĐT/email đã nhập.
- [ ] Đăng xuất → `auth.logout`; thu hồi phiên → `auth.session_revoked` với `reason` ∈ `self|manager|user_disabled|password_changed|refresh_reuse`; mở khóa tạm → `auth.lockout_cleared`.
- [ ] Log thất bại được ghi kể cả khi request trả lỗi (ghi riêng, `recordStandalone`), không làm chậm phản hồi quá 50 ms p95.
- [ ] Không có token, mật khẩu, mã OTP trong `audit_logs` (test quét bản ghi).

**Ưu tiên:** Must · **Ước lượng:** S

## US-AUD-02: Ghi log thay đổi quyền, nhân viên, cơ sở, cấu hình

**Là** Chủ sở hữu, **tôi muốn** biết ai đổi quyền của ai, lúc nào, đổi gì, **để** phát hiện leo thang quyền.

**Tiêu chí nghiệm thu**
- [ ] Ghi cùng transaction với thao tác (rollback thì không có log): `role.created|updated|deleted` (trước/sau là danh sách `{permission, scope}`), `user_role.assigned|revoked`, `user.created|disabled|enabled|identifier_changed`, `user.activation_link_created`, `user.password_reset_link_created`, `user.password_set`, `branch.created|updated|archived`, `tenant.settings_changed`.
- [ ] Trường cá nhân (tên, SĐT, email) chỉ ghi `changed`, không ghi giá trị.
- [ ] Bị từ chối do chống leo thang thì **không** tạo bản ghi thay đổi (không có thay đổi), nhưng log ứng dụng có cảnh báo kèm request id.

**Ưu tiên:** Must · **Ước lượng:** S

## US-AUD-03: Ghi log thao tác của Super Admin trên tenant

**Là** Chủ sở hữu, **tôi muốn** thấy khi nhà cung cấp phần mềm thao tác trên tenant của tôi, **để** minh bạch.

**Tiêu chí nghiệm thu**
- [ ] Tạo tenant, gán/gỡ tên miền, đổi gói/hạn mức, tạm ngưng/kích hoạt lại, tạo link kích hoạt cho chủ sở hữu đầu tiên → ghi vào `audit_logs` của tenant đó với actor loại `platform` (id của Super Admin), cùng transaction.
- [ ] Thao tác không gắn tenant (Super Admin đăng nhập, đổi mật khẩu) → ghi `platform_audit_logs` (bảng toàn hệ thống, append-only).
- [ ] Phương án ghi cả hai nơi chờ Q-17.

**Ưu tiên:** Must · **Ước lượng:** S

## US-AUD-04: Chủ sở hữu xem nhật ký

**Là** Chủ sở hữu, **tôi muốn** xem nhật ký thao tác, lọc theo người, hành động, thời gian, **để** tự kiểm tra mà không cần nhờ nhà cung cấp.

**Tiêu chí nghiệm thu**
- [ ] Danh sách phân trang cursor theo `created_at desc`, lọc theo hành động, người thực hiện, khoảng ngày (mặc định 7 ngày, tối đa 90 ngày mỗi lần truy vấn để chỉ quét vài phân vùng).
- [ ] Hiển thị tên người thực hiện và đối tượng theo id hiện tại; trường `changed` hiện "đã thay đổi".
- [ ] Chỉ người có quyền xem nhật ký (P-02) mới gọi được; khác → 403.

**Ghi chú:** chờ P-02. Không có xuất file ở S1.
**Ưu tiên:** Should · **Ước lượng:** S

## Câu hỏi mở

- Q-17 (Super Admin ghi log ở đâu), P-02 (quyền xem nhật ký).
