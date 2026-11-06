---
name: test-driven-development
description: Test viết trước ở spamkt - đỏ, xanh, dọn; bắt buộc cho sửa lỗi, logic thuần (rate limit, khung giờ, máy trạng thái lịch hẹn, quy tắc campaign, chống leo thang quyền) và 4 ca phân quyền của repository/endpoint mới; chống mock sai. Dùng khi viết tính năng hoặc sửa lỗi, trước khi viết code triển khai, và khi viết prompt cho Codex/agent thực thi.
---

# Test viết trước

Luật sắt 3 trong `docs/plan/workflow/engineering-rules.md`. Bổ sung cho DoD §5, không thay nó.

## Bắt buộc test trước (phải thấy đỏ)

- **Sửa lỗi**: test tái hiện lỗi, chạy thấy đỏ **đúng vì lỗi đó** (không phải vì lỗi cú pháp hay thiếu import), rồi mới sửa.
- **Logic thuần**: rate limit, tính khung giờ trống, máy trạng thái lịch hẹn, quy tắc campaign (khung giờ, tần suất, `opt_outs`, 24h), chống leo thang quyền, che SĐT. Viết dạng bảng (`it.each`).
- **Repository/endpoint mới**: 4 ca của DoD §5 (đúng quyền trong phạm vi → OK; thiếu quyền → 403; ngoài phạm vi → 404; tenant khác → không thấy) viết trước handler.
- **Migration có RLS/quyền**: test SQL (`apps/api/test/db/*.test.sql`) hoặc test catalog khẳng định quyền/policy trước, rồi mới viết migration.
- **Luồng tin nhắn**: test chống trùng `(channel_account_id, zalo_msg_id)` và test lỗi không mất sự kiện, trước code xử lý.

Phần còn lại (UI, nối dây, config) không bắt buộc đỏ trước, nhưng phải có test trong cùng PR.

## Vòng lặp

1. **Đỏ**: một test, một hành vi, tên mô tả hành vi (`returns 404 for a conversation of another branch`).
2. **Xem đỏ**: chạy, đọc thông điệp lỗi, đúng là lỗi mong đợi. Test xanh ngay từ đầu = test sai hoặc hành vi đã có.
3. **Xanh**: code tối thiểu để qua. Không thêm tùy chọn chưa cần (YAGNI).
4. **Xem xanh**: test đó và test cũ cùng xanh, output sạch.
5. **Dọn**: đổi tên, bỏ trùng, giữ xanh.

Ghi bằng chứng vào PR (mục "Đã kiểm chứng"): tên test + dòng lỗi lúc đỏ + kết quả lúc xanh. Codex trong sandbox không chạy được test có DB thì ghi "test viết trước, chưa chạy được đỏ vì sandbox"; điều phối viên chạy lại khi kiểm chứng.

## Mock ở spamkt

- **Không mock** Postgres, RLS, Redis, BullMQ: test tích hợp dùng Postgres/Redis của Compose (DoD §5). RLS chỉ được kiểm khi chạy bằng role thật (`spa_app`) trong `withTenant`.
- **Chỉ giả lập** ranh giới ra ngoài: Zalo (`FakeChannel`), Web Push, S3 khi test không cần MinIO, đồng hồ (`vi.useFakeTimers` cho khung giờ, 24h, 15 phút giữ chỗ).
- Không khẳng định trên hành vi của mock (`expect(mock).toHaveBeenCalled()` là duy nhất) khi có thể khẳng định trên kết quả thật (dòng trong DB, phản hồi HTTP, sự kiện outbox).
- Không thêm method/cờ chỉ để test vào code production. Cần thì đưa vào helper test.
- Mock phải đủ cấu trúc như đối tượng thật (cùng trường mà code phía dưới dùng); thiếu trường thì test xanh giả.

## Dấu hiệu dừng

Viết code trước rồi "thêm test sau"; test xanh ngay lần đầu mà không giải thích được; "test này hiển nhiên"; xóa hoặc `.skip` test đỏ để qua CI (R3, cấm); sửa khẳng định của test cho khớp code sai.
