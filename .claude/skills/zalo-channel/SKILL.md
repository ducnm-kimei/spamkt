---
name: zalo-channel
description: Quy tắc kênh Zalo của spamkt - zca-js trong apps/zalo-gateway, interface MessagingChannel, luồng tin vào không mất tin, hàng đợi gửi theo tài khoản có rate limit, quy tắc bảo vệ campaign. Dùng khi làm zalo-gateway, module channel/chat/campaign, rate limiter, sức khỏe phiên, hoặc bất cứ đâu gửi/nhận tin Zalo.
---

# Kênh Zalo

Nguồn chuẩn: brief §3 (rủi ro zca), §4 (quy tắc tài khoản), §6 (chat), §10 (campaign). Bất biến 4, 5, 6 trong `CLAUDE.md`. Kiến trúc: `docs/plan/architecture.md` §2.1, §2.2, §7.

## Ranh giới

- Chỉ `apps/zalo-gateway` import `zca-js` (ESLint `no-restricted-imports` chặn nơi khác). Phiên bản pin chính xác; nâng cấp là PR riêng có ghi chú thay đổi.
- Lõi dùng `MessagingChannel` trong `packages/shared`: `start(account)`, `stop`, `onEvent`, `send(command)`, `downloadMedia`, `status()`. Loại kênh: `zalo_personal` (Phase 1), `zalo_oa` (chừa sẵn, chưa làm).
- Test và agent dùng `FakeChannel`, không bao giờ đăng nhập Zalo thật. Spike chỉ dùng tài khoản thử nghiệm do chủ dự án cung cấp.

## Tài khoản

- Mỗi cơ sở kết nối đúng 1 tài khoản Zalo của spa (giới hạn bằng cấu hình; schema `channel_accounts` 1–n theo `branch_id`).
- Chỉ Chủ sở hữu (`channel.connect`) được kết nối, quét QR lại, gỡ. Nhân viên không thêm Zalo cá nhân.
- Cookie mã hóa (`session_enc`), giải mã chỉ trong gateway. Phiên rớt / hết hạn → trạng thái `disconnected`, push cho Chủ sở hữu, màn hình quét QR lại.
- Mỗi tài khoản một listener; lỗi một phiên không làm sập tiến trình (bắt lỗi theo phiên, restart riêng).

## Tin vào: không mất tin

1. Gateway nhận sự kiện → `XADD` Redis Stream `zalo:events` với `tenant_id`, `channel_account_id`, payload thô → không chờ xử lý.
2. Worker đọc bằng consumer group, trong `withTenant`: lưu `channel_events_raw`, upsert `messages` với `ON CONFLICT (channel_account_id, zalo_msg_id) DO NOTHING`, tìm/tạo customer + conversation, outbox `message.received` → commit → **rồi mới** `XACK`.
3. Lỗi xử lý → không `XACK`; sau N lần chuyển sang stream lỗi (dead letter) + cảnh báo, không bỏ.
4. Media tải về S3 bằng job riêng (`tenants/<id>/media/…`), tạo thumbnail.
5. Reconnect: health-check 30–60 s, backoff; sau khi nối lại lấy lịch sử gần đây đưa vào cùng stream; chống trùng xử lý phần trùng.
6. Tin spa gửi từ điện thoại (ngoài hệ thống) → lưu với `origin = 'other_device'`.
7. Đo: thời điểm Zalo → lưu → hiện trên dashboard (mục tiêu < 2 s p95); bảng sức khỏe: trạng thái, lần nhận tin cuối, số lần rớt 24h.

## Tin ra: luôn qua hàng đợi theo tài khoản

- API kiểm quyền → `messages` trạng thái `queued` → BullMQ queue `send:<channel_account_id>` (concurrency 1). Không có đường gọi gateway trực tiếp.
- Ưu tiên: chat tay > nhắc lịch/xác nhận lịch > campaign.
- Rate limiter theo tài khoản: tin/giờ, tin/ngày (cấu hình, mặc định thận trọng), độ trễ ngẫu nhiên giữa tin; hạn mức riêng thấp hơn cho người chưa kết bạn (con số chốt sau PoC, `open-questions.md` Q-01).
- Kết quả `sent` / `failed` (kèm mã lỗi) cập nhật realtime; retry có giới hạn với lỗi tạm thời, không retry lỗi bị chặn.

## Campaign: quy tắc kiểm ở server

Trước khi đưa từng người nhận vào hàng đợi, kiểm và ghi lý do bỏ qua vào `campaign_recipients`:
- trong khung giờ cho phép (mặc định 8:00–20:00 giờ VN);
- tần suất tối đa mỗi khách (mặc định ≤ 2 tin campaign/tuần);
- không có trong `opt_outs` (khách trả lời "dừng" → tự thêm);
- không có hội thoại mở hoặc được nhắn tay trong 24h;
- khách có trong CRM của tenant (không có tính năng nhập danh sách số lạ);
- tự tạm dừng campaign khi tỉ lệ lỗi vượt ngưỡng; khách trả lời tin campaign → vào hộp chat của người phụ trách.
