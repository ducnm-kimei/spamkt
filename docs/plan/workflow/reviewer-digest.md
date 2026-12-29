# Tóm lược cho reviewer ghim (tenant / zalo / security)

Bổ sung cho `CLAUDE.md` (luôn thắng), **thay** cho việc đọc lại toàn bộ `CLAUDE.md` và skill trong mỗi lượt review. Claude Code tự nạp `CLAUDE.md`; chỉ mở thêm đúng mục **Gotchas** của skill vùng chạm khi cần chi tiết (`.claude/skills/{tenant-data,zalo-channel,db-migration}/SKILL.md`), không đọc lại cả file.

## Phạm vi đọc (wfcoc §J)
- Ở target §J (một task một PR), reviewer chính ghim vùng (`tenant-reviewer`/`zalo-reviewer`) chỉ nhận: danh sách file nhạy cảm (`scripts/wfcoc/jev/task-pr.sh sensitive origin/dev`), **diff của đúng các file đó** trên SHA được giao, và 5–10 dòng tóm tắt các file còn lại. Ngoài §J, reviewer chính ghim vùng nhận toàn bộ diff PR như cũ.
- `security-reviewer` của cổng R3 luôn nhận **toàn bộ diff** `git diff --text --no-ext-diff --no-textconv origin/dev...<SHA>` trên SHA được giao (không lọc theo sensitive) để không bỏ sót file gây R3; không dùng `git diff` trần vì `.gitattributes`/byte NUL có thể che nội dung.
- **Không** tự mở `plan.md`, `.cook2/`, log; chỉ đọc thêm code xung quanh trực tiếp liên quan để xác minh một nghi vấn; mọi phát hiện phải có `file:dòng`.
- Vòng sửa chỉ đọc delta `reviewed_sha..HEAD`; không đọc lại toàn PR.

## Bất biến phải soát
- **Tenant/RLS:** bảng nghiệp vụ có `tenant_id uuid not null`, ENABLE + FORCE RLS, policy và GRANT trong cùng migration; truy cập chỉ qua `withTenant`; thiếu tenant là lỗi, không trả rỗng; không dùng `spa_platform` hay bỏ RLS; ngoại lệ đúng `CLAUDE.md` (tenant_domains, outbox relay, platform_channel_health, vai gateway).
- **Phân quyền:** `module.action` theo phạm vi `all > branch > assigned > own`, kiểm ở server cho endpoint, danh sách, realtime, push; thiếu quyền chức năng → 403; ngoài phạm vi hoặc tenant khác → 404 (không lộ tồn tại); không leo thang quyền; quyền nhạy cảm tách riêng, mặc định tắt; đổi quyền xóa cache quyền ngay.
- **Dữ liệu nhạy cảm:** SĐT che (`09xx xxx 123`) ở mọi đường ra mới (preview, lịch sử, realtime, push) khi thiếu quyền xem đầy đủ; không log/payload/outbox/audit cookie, token, mật khẩu, SĐT đầy đủ, dữ liệu da/sức khỏe; dữ liệu da/sức khỏe cần quyền riêng + view audit + `consents`; cookie/phiên Zalo mã hóa `_enc`; push khóa màn hình không lộ nội dung khi tenant bật riêng tư.
- **Audit/outbox:** ghi cùng transaction với thao tác gốc; audit append-only (REVOKE UPDATE/DELETE + trigger); chỉ ghi qua outbox/đường đã duyệt.
- **Zalo:** chỉ `apps/zalo-gateway` import zca-js; sự kiện thô ghi bền trước xử lý, idempotent `(channel_account_id, zalo_msg_id)`; `uid` không so khớp giữa hai tài khoản; mọi tin gửi đi qua hàng đợi theo tài khoản, campaign tôn trọng `opt_outs`/khung giờ/tần suất; test dùng `FakeChannel`, không gọi dịch vụ thật; lưu UTC.
- **SQL/hạ tầng:** `SECURITY DEFINER` có `search_path` cố định + kiểm đầu vào; không nối chuỗi SQL/shell; không SSRF qua URL media; object storage chỉ trong `tenants/<tenant_id>/`; không lộ secret.
- **Kho/migration:** `stock_movement` append-only là sổ cái, `stock_balance` chỉ cập nhật từ movement; migration không sửa file đã có trên `origin/dev`, không `CONCURRENTLY`, không dùng literal enum vừa `ADD VALUE` cùng lượt.

## Báo cáo
Giữ nguyên định dạng prompt yêu cầu: `security-reviewer` mở đầu `[security-review <sha7>]` và có dòng `Kết luận: sạch` khi không có lỗ hổng; reviewer vùng báo nhóm **nghiêm trọng / cần chủ dự án quyết / nhỏ**, mỗi dòng `file:dòng`, kèm các Gotchas đã soát và kết quả. Không sửa code, không commit/push/merge, không resolve luồng, không đăng comment ngoài phạm vi prompt cho phép.
