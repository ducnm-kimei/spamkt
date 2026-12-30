---
name: zalo-channel
description: Quy tắc kênh Zalo của spamkt - zca-js trong apps/zalo-gateway, interface MessagingChannel, luồng tin vào không mất tin, hàng đợi gửi theo tài khoản có rate limit, quy tắc bảo vệ campaign. Dùng khi làm zalo-gateway, module channel/chat/campaign, rate limiter, sức khỏe phiên, hoặc bất cứ đâu gửi/nhận tin Zalo.
---

# Kênh Zalo

Nguồn chuẩn: brief §3 (rủi ro zca), §4 (quy tắc tài khoản), §6 (chat), §10 (campaign). Bất biến 4, 5, 6 trong `CLAUDE.md`. Kiến trúc: `docs/plan/architecture.md` §2.1, §2.2, §7 và **`docs/plan/adr/0001-zalo-gateway-zca.md`**. Hành vi thật của zca-js 2.2.0 (msgType, trường trả về, độ trễ, lỗi): `docs/research/zca-spike/REPORT.md`; code tham khảo đã vá lỗi: `docs/research/zca-spike/src/main.ts`.

## Ranh giới

- Chỉ `apps/zalo-gateway` import `zca-js` (ESLint `no-restricted-imports` chặn nơi khác). Ghim `2.2.0`; nâng cấp là PR riêng và phải chạy lại danh sách kiểm chứng trong báo cáo spike.
- Lõi dùng `MessagingChannel` trong `packages/shared`: `start(account)`, `stop`, `onEvent`, `send(command)`, `downloadMedia`, `status()`. Loại kênh: `zalo_personal` (Phase 1), `zalo_oa` (chừa sẵn, chưa làm).
- Test và agent dùng `FakeChannel`, không bao giờ đăng nhập Zalo thật. Spike chỉ dùng tài khoản thử nghiệm do chủ dự án cung cấp.

## Tài khoản

- Một cơ sở có thể gắn nhiều tài khoản Zalo của spa và một tài khoản dùng chung nhiều cơ sở (`channel_account_branches`, A15, Q-27); chat theo danh sách Zalo của cơ sở (A8/A14, ADR 0003).
- Kết nối, quét QR lại, gỡ cần `channel.connect` (S15-03, ADR 0003 M9): Chủ sở hữu luôn có (`all`); Quản lý có ở phạm vi `branch`, chỉ trên tài khoản liên kết tới cơ sở của mình; role tùy chỉnh không giữ được. Gỡ tài khoản dùng chung nhiều cơ sở và sửa danh sách cơ sở của tài khoản cần `all`. Nhân viên không thêm Zalo cá nhân.
- Cookie mã hóa (`session_enc`), giải mã chỉ trong gateway. Phiên rớt / hết hạn → trạng thái `disconnected`, push cho Chủ sở hữu, màn hình quét QR lại.
- Mỗi tài khoản một **tiến trình con** do tiến trình giám sát fork; gặp lỗi phiên thì tiến trình con thoát, giám sát khởi động lại với backoff (ADR 0001). Mã đóng `3000`/`3003` = phiên bị chiếm (ai đó mở Zalo Web) → không khởi động lại, trạng thái `taken_over`, báo Chủ sở hữu.
- Quy định vận hành cho spa: không mở Zalo Web bằng tài khoản đã kết nối; app điện thoại dùng bình thường.

## Tin vào: không mất tin

1. Gateway nhận sự kiện → `XADD` Redis Stream `zalo:events` với `tenant_id`, `channel_account_id`, payload thô → không chờ xử lý.
2. Worker đọc bằng consumer group, trong `withTenant`: lưu `channel_events_raw`, upsert `messages` với `ON CONFLICT (channel_account_id, zalo_msg_id) DO NOTHING`, tìm/tạo customer + conversation, outbox `message.received` → commit → **rồi mới** `XACK`.
3. Lỗi xử lý → không `XACK`; sau N lần chuyển sang stream lỗi (dead letter) + cảnh báo, không bỏ.
4. Media tải về S3 bằng job riêng (`tenants/<id>/media/…`), tạo thumbnail.
5. Reconnect: health-check 30–60 s, backoff; sau khi nối lại lấy lịch sử gần đây đưa vào cùng stream; chống trùng xử lý phần trùng.
6. Tin spa gửi từ điện thoại (ngoài hệ thống) → lưu với `origin = 'other_device'`.
7. Đo: thời điểm Zalo → lưu → hiện trên dashboard (mục tiêu < 2 s p95); bảng sức khỏe: trạng thái, lần nhận tin cuối, số lần rớt 24h.

## Tra hồ sơ (S15-09, ADR 0003 M14, M17, M18)

- UID mới vào → ingest chèn `zalo_profile_lookups` `pending` cùng transaction tạo định danh `zalo_uid` (không gọi mạng trong ingest; tra inline mặc định tắt: `ZALO_PROFILE_INLINE_WAIT_MS` mặc định 0, chỉ bật khi đặt > 0; hồ sơ tạm theo UID rồi tra lại bền).
- Worker `channel.profile_sweep` (`profile-sweep.ts`) hỏi gateway `getUserInfo` qua Redis + IPC (`profile-server.ts`), lane `profile` ≤ 20 lượt/giờ/tài khoản (cấu hình chỉ siết), chờ ≤ 10 s; lỗi thì backoff, 10 lần → `failed`.
- SĐT trả về chuẩn hóa E.164 trong gateway (`zaloPhoneToE164`), sai dạng → `invalid_phone`; liên kết qua `linkZaloPhone` theo thứ tự khóa M17: gắn UID vào khách đang giữ SĐT, thêm SĐT cho khách của UID, hoặc ghi `customer_identity_conflicts` (không tự gộp).
- Không log/in SĐT; sự kiện chỉ mang outcome. Smoke: `make smoke-zalo` bước `profile` (mã 18) ghi `profiles.json` SĐT giả cho UID của tin vào. S15-14 thêm nhánh `globalId` (g).

## Bài học bắt buộc từ spike (zca-js 2.2.0)

| Hiện tượng đã thấy | Cách xử lý bắt buộc |
| --- | --- |
| Listener bị đóng `1006` sau 35 phút – 7 giờ, thư viện không tự nối lại | Tiến trình con thoát → khởi động lại → đăng nhập bằng phiên đã lưu (~11 s, không cần QR) |
| Sau mất mạng, socket chết nhưng vẫn báo `connected`, không có sự kiện đóng (zca-js ping không kiểm phản hồi) | Dò sống mỗi 60 s bằng `requestOldMessages`; 20 s không có `old_messages` → thoát. Chỉ báo `connected` khi lần dò gần nhất có phản hồi |
| Echo tin mình gửi tới **trước** khi `sendMessage` trả `msgId` (lệch 1 ms) | Tạo `messages` `queued` trước khi gửi; ghép theo `external_message_id` theo cả hai thứ tự; không suy `origin` từ thứ tự đến |
| `msgType`: văn bản `webchat`, sticker `chat.sticker`, ảnh `chat.photo`, video `chat.video.msg`, tệp `share.file`, voice `chat.voice` (AAC) | Chuẩn hóa đủ các loại; `webchat` không cho biết thiết bị gửi, dùng `origin` |
| Ảnh/video/tệp/voice có `href` CDN Zalo công khai, có thể hết hạn | Tải ngay về S3; không trả link CDN cho trình duyệt |
| Người lạ: không có SĐT; bạn bè hoặc người có trong danh bạ: có SĐT (`84…`); `globalId` ≠ `userId` | Hồ sơ khách từ người lạ chỉ có Zalo ID; chuẩn hóa SĐT về một dạng trước khi so khớp |
| `undo` mang `globalMsgId` = `msgId` tin gốc | Đặt `recalled_at` cho đúng tin, giữ nội dung gốc theo quyền |
| Lấy bù trả mọi tin kể từ lúc tài khoản được kết nối; không có tin trước đó | Lấy bù sau mỗi lần `connected`; nói rõ với spa: lịch sử chỉ có từ lúc kết nối |
| `uid` của cùng một người giữa 2 tài khoản: **khác nhau** (Q-07 đã kiểm 07/12/2026); `globalId` giống nhau | `uid` luôn kèm `channel_account_id`, không bao giờ so giữa hai tài khoản; chỉ khớp khách theo `globalId` trong cùng tenant (A17, S15-14): UID mới trùng g thì gắn vào hồ sơ có sẵn, hồ sơ tạm sạch tự gộp, còn lại ghi xung đột, không gộp ngầm; không log/trả g qua DTO |
| Tốc độ gửi an toàn: **chưa đo** (Q-01) | A16 (S15-13): cách ≥ 2 s + ngẫu nhiên < 1 s, không trần tin/giờ, tin/ngày; `findUser` 30/giờ, chỉ từng khách, không quét hàng loạt |

## Tin ra: luôn qua hàng đợi theo tài khoản

- API kiểm quyền → `messages` trạng thái `queued` → BullMQ queue `send:<channel_account_id>` (concurrency 1). Không có đường gọi gateway trực tiếp.
- Ưu tiên: chat tay > mã xác minh cổng khách > tra SĐT/hồ sơ > nhắc lịch/xác nhận lịch > campaign.
- Rate limiter theo tài khoản (A16, S15-13): giãn cách ≥ 2 s + ngẫu nhiên < 1 s giữa hai tin, giữ qua khởi động lại; không trần tin/giờ, tin/ngày (cấu hình chỉ siết, đặt lại trần được trong 1–1000; hằng số ở `packages/shared/src/send-limits.ts`); campaign tối đa 150 tin/giờ: người chưa kết bạn 1 tin mỗi 5 phút (12/giờ), khách đã kết bạn 138/giờ, không trần ngày (`docs/plan/decisions/2026-12-30-campaign-stranger-pace.md`).
- Kết quả `sent` / `failed` (kèm mã lỗi) cập nhật realtime; retry có giới hạn với lỗi tạm thời, không retry lỗi bị chặn.

## Campaign: quy tắc kiểm ở server

Trước khi đưa từng người nhận vào hàng đợi, kiểm và ghi lý do bỏ qua vào `campaign_recipients`:
- trong khung giờ cho phép (mặc định 8:00–20:00 giờ VN);
- tần suất tối đa mỗi khách (mặc định ≤ 2 tin campaign/tuần);
- không có trong `opt_outs` (khách trả lời "dừng" → tự thêm);
- không có hội thoại mở hoặc được nhắn tay trong 24h, đã có hội thoại trên tài khoản gửi (mặc định; campaign gửi một lần có thể chọn gửi cả từng nhóm, `docs/plan/decisions/2026-12-25-campaign-audience-options.md`);
- khách có trong CRM của tenant (không có tính năng nhập danh sách số lạ; list upload vào segment phải thành khách CRM trước, `segment-import-spec.md`);
- tự tạm dừng campaign khi tỉ lệ lỗi vượt ngưỡng; khách trả lời tin campaign → vào hộp chat của người phụ trách.

## Gotchas (lỗi nghiêm trọng review đã bắt, thêm khi gặp lần 2)

- **"Gửi lại" không bao giờ gửi tin đã có `zalo_msg_id`/`cli_msg_id`** (echo có thể tới sau khi tin bị đánh `failed`): trả 409 (#456).
- **Composer: xóa ô nhập ngay khi tin tạm hiện**, "Gửi lại" dùng đúng khóa idempotency cũ; nếu không, Enter lần nữa tạo khóa mới và khách nhận hai lần. Tin tạm lỗi giữ ngoài cache để tải lại danh sách không làm mất nút Gửi lại (#484).
- **Tin trả lời từ điện thoại Zalo của spa (`other_device`) chuyển hội thoại sang "chờ khách"** như tin gửi từ web (US-INB-08, #420).
- **Lỗi một tài khoản không làm dừng consumer của tài khoản khác**: cô lập theo `channel_account_id`, có test (#416).
- Không thêm khóa trên `channel_accounts` ở đường gửi: phía nhận tin cũng khóa, dễ deadlock; relay tự từ chối job của tài khoản đã gỡ (#456).
