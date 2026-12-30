# ADR 0001: Zalo gateway dùng zca-js, mỗi tài khoản một tiến trình con

Trạng thái: Chấp nhận (2026-10-19) · Ngày: 2026-10-17 · Kế thừa: ADR 0007 của workshopman-crm và spike 08/10/2026 (`docs/research/zca-spike/REPORT.md`) · Bổ sung: [ADR 0003](0003-multi-branch-zalo.md) (12/2026)

## Bối cảnh

- Brief §2, §3: Zalo cá nhân qua **zca-js** (API không chính thức, giả lập Zalo Web), service riêng, mỗi tài khoản Zalo một listener, restart từng phiên mà không ảnh hưởng API.
- Spike ở workshopman-crm (zca-js 2.2.0, tài khoản thật, bạn bè và người lạ) đã kiểm chứng: đăng nhập QR và đăng nhập lại bằng phiên đã lưu; nhận mọi loại tin; đồng bộ tin trả lời từ điện thoại; gửi tin, chống trùng; thu hồi, cảm xúc, đã xem; `findUser` theo SĐT, sự kiện kết bạn; lấy bù tin sau mất kết nối.
- Spike tìm ra 3 lỗi của thư viện/giao thức, cả 3 đều cần **khởi động lại cả phiên** mới phục hồi: listener đóng `1006` không tự nối lại; socket chết vẫn báo `connected`; echo tin gửi tới trước `msgId`.
- Giới hạn của Zalo (không phải của thư viện): không có SĐT người lạ; gửi cho người lạ phụ thuộc cài đặt riêng tư; không có lịch sử chat trước lúc kết nối; mỗi tài khoản chỉ một phiên web.
- Quy mô §13: 300 tài khoản Zalo ban đầu.

## Phương án

1. Một tiến trình Node giữ nhiều instance zca-js, khởi động lại phiên trong tiến trình. Rẻ nhất, nhưng chưa kiểm chứng việc tạo lại instance zca-js trong cùng tiến trình có sạch không (timer, socket, trạng thái toàn cục); một lỗi không bắt được làm sập mọi phiên.
2. Mỗi tài khoản một container (cách của workshopman-crm). Cô lập tốt, phục hồi bằng `restart: unless-stopped` đã kiểm chứng; nhưng 300 container và cần supervisor gọi Docker API.
3. **Một service `zalo-gateway` = tiến trình giám sát + mỗi tài khoản một tiến trình con** (`child_process.fork`). Tiến trình con chạy đúng mô hình spike (một tiến trình = một tài khoản, gặp lỗi thì thoát); tiến trình giám sát khởi động lại tiến trình con với backoff.

## Quyết định

Chọn **3**.

**Giám sát (`apps/zalo-gateway/src/supervisor`)**
- Đọc danh sách `channel_accounts` cần chạy (qua `withTenant` từng tenant, hoặc lệnh từ API qua Redis), fork một tiến trình con mỗi tài khoản, truyền phiên đã giải mã qua IPC (không qua argv/env).
- Tiến trình con thoát mã ≠ 0 → khởi động lại sau 10 giây, backoff tới 5 phút, quá 10 lần/giờ thì dừng và báo `blocked`.
- Mã đóng `3000`/`3003` (phiên bị chiếm, ví dụ mở Zalo Web) → **không** khởi động lại; trạng thái `taken_over`, push cho Chủ sở hữu.
- Shard theo tài khoản khi cần nhiều instance gateway (Phase 1: một instance).

**Tiến trình con (`apps/zalo-gateway/src/session`, `src/channel`) — quy tắc từ spike**
- `selfListen: true`: tin gõ trên điện thoại cũng về hệ thống với `origin = other_device` (Zalo đẩy tin của chính tài khoản với `uidFrom = "0"`).
- **Ghép tin gửi đi theo `external_message_id` theo cả hai thứ tự**: lõi tạo `messages` trạng thái `queued` trước khi gửi; khi `sendMessage` trả `msgId` hoặc echo tới (bất kể cái nào trước), ghép vào cùng bản ghi, `origin = staff`/`campaign`. Không phân loại `origin` theo thứ tự đến.
- **Đóng bất thường** (`1006` sau 35 phút – 7 giờ): thoát, để giám sát khởi động lại, đăng nhập bằng phiên đã lưu (spike: vẫn hợp lệ sau ~9 giờ, nối lại sau ~11 giây, không cần QR).
- **Dò sống**: mỗi 60 giây gọi `requestOldMessages` qua chính socket; 20 giây không có `old_messages` → thoát (socket chết). Trạng thái `connected` chỉ báo khi lần dò gần nhất có phản hồi.
- **Lấy bù sau mỗi lần `connected`**: `requestOldMessages`; tin trùng bị loại bởi unique `(channel_account_id, zalo_msg_id)`.
- **Media**: link CDN Zalo công khai, có thể hết hạn → job tải về S3 ngay; API chỉ trả presigned URL của S3.
- **Thu hồi**: sự kiện `undo` có `globalMsgId` = `msgId` tin gốc → đặt `recalled_at`, không xóa nội dung (ai xem được nội dung gốc: `open-questions.md` Q-10, tạm thời chỉ Chủ sở hữu).
- **Sự kiện thô** `XADD` vào Redis Stream `zalo:events` kèm `tenant_id`, `channel_account_id` (không ghi file như spike).
  - Cập nhật S2-06 (11/2026): mỗi tài khoản một stream `zalo:events:<channel_account_id>`, dead letter chung `zalo:events:dead`, chỉ mục `zalo:events:streams`; lý do ở `apps/zalo-gateway/README.md`.
- **Rate limit** ([A16](../decisions/2026-12-07-customer-app-owner-answers.md), chủ dự án 07/12/2026, code S15-13): mỗi tài khoản gửi tuần tự, cách nhau ≥ 2 giây + ngẫu nhiên < 1 giây ở tiến trình con (S15-13a), giữ qua khởi động lại; hàng đợi BullMQ của lõi đổi theo ở S15-13b; không có trần tin/giờ, tin/ngày chung (cấu hình chỉ siết, đặt lại trần được trong 1–1000); `findUser` ≤ 30 lần/giờ. Tra hồ sơ theo UID (`getUserInfo`, lô tối đa 50) thêm khoảng cách tối thiểu 10 phút giữa hai lượt mỗi tài khoản (chủ dự án 22/12/2026), trên trần 20 lượt/giờ. Campaign vẫn chịu trần campaign 150/giờ, không trần ngày (chủ dự án 16/12/2026; trước là 3/giờ, 25/ngày, Q-49 (b)). Trước S15-13: 20 tin/giờ, 150/ngày, cách ≥ 5 giây, `findUser` 10/giờ.
- **`findUser`** chỉ gọi từng khách (nhân viên bấm, hoặc campaign tới khách chưa kết bạn trong hạn mức); không bao giờ quét hàng loạt khi import.
- **Phiên** (cookie + imei + user agent) lưu `channel_accounts.session_enc` qua `platform/crypto`; không ghi log, không ghi file trên server.
- **Ghim** `zca-js` chính xác; nâng cấp phải chạy lại danh sách kiểm chứng trong `docs/research/zca-spike/REPORT.md`.
  - Cập nhật 22/12/2026: `zca-js` đang ghim `2.4.0`. Module mã hóa mới của Zalo làm `syncMessages` của bản này lỗi, nên image gateway vá `zca-js` lúc build (`apps/zalo-gateway/patches/zca-zproto.mjs`, có test). Script báo lỗi build khi mã glue đổi; gỡ bản vá khi `zca-js` phát hành phần sửa.
  - Cập nhật 23/12/2026: xin các đợt tin liền nhau khi đồng bộ từ điện thoại làm Zalo đóng socket (`1006`) và `syncMessages` chỉ trả kết quả khi xong hết. Bản vá `patches/zca-sync-batches.mjs` thêm `pauseMs` (gateway nghỉ 5 giây giữa các đợt), `onBatch` (ghi hàng đợi từng đợt) và `skipPartitions` (chạy tiếp sau khi kết nối lại). Spike 112 hội thoại: không nghỉ thì đứt ở yêu cầu lấy tin thứ tư, nghỉ 5 giây thì đủ 15.204 tin. Chưa kiểm chứng với tài khoản hàng nghìn hội thoại, cũng chưa kiểm việc chạy tiếp trên tài khoản thật.
  - Cập nhật 30/12/2026: tài khoản 635 hội thoại vẫn bị đóng socket (`1006`) khi nghỉ 5 giây: bốn lần trong một giờ, đều ở yêu cầu lấy tin thứ 4 hoặc thứ 6; chạy tiếp sau khi kết nối lại thì được. Chủ dự án chốt nghỉ **20 giây** và lấy **30 ngày** (trước là 14). Chưa kiểm chứng trên tài khoản thật: 20 giây có hết đứt không, điện thoại có trả đủ tin quá 14 ngày không.

**Trạng thái phiên** báo về lõi: `qr_required`, `connecting`, `connected`, `disconnected`, `taken_over`, `blocked`.

## Hệ quả

- Lỗi một tài khoản chỉ khởi động lại tiến trình con của tài khoản đó; API và các phiên khác không bị ảnh hưởng.
- Bộ nhớ: mỗi tiến trình con tốn RAM riêng (cần đo; ước tính vài chục MB/tài khoản) → giới hạn số tài khoản mỗi instance gateway theo đo đạc ở S2.
- Thời gian phản hồi của tin trả lời từ điện thoại chỉ đo được theo tài khoản; báo cáo theo nhân viên tính tin gửi trong hệ thống.
- Lịch sử chat chỉ có từ lúc kết nối; người lạ không có SĐT cho tới khi khách cung cấp.
- `uid` luôn lưu kèm `channel_account_id`, không dùng để khớp xuyên tài khoản. **Kết quả Q-07 ngày 07/12/2026:** ba người trên hai tài khoản cho `uid` khác nhưng `globalId` giống theo từng người (spike mục 7); chủ dự án chốt [A17](../decisions/2026-12-07-customer-app-owner-answers.md). S15-14a thêm `customer_global_ids` và cờ `provisional`; S15-14b khớp `globalId` khi tra hồ sơ, tự gộp hồ sơ tạm sạch, còn lại xung đột id-only; tạo hồ sơ tạm khi nhận tin làm ở S15-14c. `uid` vẫn kèm tài khoản. Thiếu ID không đoán; tra lỗi không chặn tin; các định danh trỏ khác hồ sơ thì không tự gộp/ghi đè.
- Nhiều cơ sở (S15, [ADR 0003](0003-multi-branch-zalo.md)): một Zalo vẫn một dòng `channel_accounts`, một phiên, một tiến trình con, một hàng đợi; cơ sở dùng Zalo qua bảng nối `channel_account_branches`, `branch_id` thành cơ sở tạo. Gộp khách theo `globalId` trong tenant theo M13–M18: bước khớp/gộp đã làm ở S15-14b (tự gộp hồ sơ tạm sạch, còn lại xung đột id-only), tạo hồ sơ tạm khi nhận tin làm ở S15-14c.
- Zalo OA/ZNS (Phase 2) là một adapter `MessagingChannel` khác, không cần tiến trình con.
