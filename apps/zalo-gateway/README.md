# zalo-gateway

Service riêng chạy zca-js (ADR 0001). Hướng dẫn chạy và kiểm thử với tài khoản thử nghiệm sẽ bổ sung khi nối adapter (S0-10g8/g9).

## Ingress: listener → `zalo:events` (`src/channel/ingest.ts`)

- Mỗi lời gọi (tin, thu hồi, lịch sử, sự kiện phụ, thông báo gửi, `sweep`, `drain`) là một lệnh trong một hàng FIFO có giới hạn (`maxCommands`, tính cả rào đang chờ). Đầy → `ingest_overloaded`; không tiến triển (một bước xong, một admission được cấp, một lần ghi bền) trong `stallTimeoutMs` → `ingest_stalled`. Mặc định = `writer.maxStallMs` (94 s với writer mặc định) + 10 s, và phải lớn hơn `writer.maxStallMs`, nên lỗi của writer luôn được báo trước. Cả hai là lỗi dính: `onFatal`, tiến trình con thoát, lấy bù lại.
- Raw ghi bền trước khi chuẩn hóa hay ghép echo. Mọi lần ghi qua `writer.admit` (chờ chỗ theo FIFO, không thăm dò, không bộ đệm riêng).
- Adapter chỉ gọi SDK gửi sau khi promise `sendStarted` resolve (khi đó `begin` đã chạy sau mọi tin tới trước); reject = không gửi.
- `onComplete` là ack từng entry (XACK, g7), không phải con trỏ: entry xong không theo thứ tự.
- `history` (cả rỗng, cả không phải mảng) và `drain` là rào: chờ mọi entry trước nó ghi bền và xả echo đang giữ. Echo xả ra mang `other_device` tạm; lõi nâng lại khi ghép bền (quyết định 1(a)). Hệ quả: lần dò sống 60 s có thể xả sớm echo của một lệnh gửi đang bay; g8 xem lại (#120).

**Bộ nhớ:** lệnh trong hàng (≤ `maxCommands`) + output đang ghi (≤ `outputWindow`) + context trong correlator (≤ `maxEntries`) + các khoảng hoàn tất gọn + job/waiter của writer. Đầu vào được chép (`structuredClone`) khi nhận, nên một lô `old_messages` chiếm thêm O(kích thước lô) tới khi xử lý xong. g8/g9 phải giới hạn kích thước trang lịch sử (hoặc spool bền) nếu cần trần heap tuyệt đối.

**Ghi lặp lịch sử:** mỗi item zca-js giao đều được lưu raw trước khi diễn giải, nên trả lời dò sống bằng cả lịch sử gần đây tốn 2 XADD mỗi item mỗi lần (test: 3 item × 2 lần = 12 entry; dò rỗng = 0). Ingress không khử trùng (cache cục bộ không an toàn); lõi khử trùng theo `(channel_account_id, zalo_msg_id)`. g8/g9 dùng mốc lịch sử tăng dần nếu zca-js có, nếu không thì đo chi phí này.

**Độ trễ:** FIFO nghiêm ngặt: mỗi item tốn một vòng XADD raw nối tiếp, output đi song song trong cửa sổ. Một tin trực tiếp tốn 2 vòng Redis, cộng 2N vòng nếu đứng sau lô lấy bù N item (test đếm vòng). Đo một lần (Docker trên macOS, XADD giả 2 ms, tin trực tiếp mỗi 4 ms): p95 21–38 ms khi có echo đang giữ; p95 ≈ 620–635 ms sau lô 100 item. Khi Redis lỗi, chờ tới hạn của writer (`admissionTimeoutMs`, mặc định 52 s) rồi lỗi dính. Mục tiêu < 2 s p95 chỉ đúng khi lô lấy bù nhỏ và Redis khỏe; p95 thật đo ở dashboard khi có adapter + worker.

## Khôi phục raw: consumer group của gateway (`src/channel/raw-consumer.ts`, S0-10g7)

- Mỗi tài khoản một group `gateway:<channelAccountId>` trên `zalo:events` (tạo ở `$`), consumer `gateway`. Gateway chỉ XACK group của mình, không bao giờ đụng group của lõi.
- `recover()` chạy trước khi mở phiên Zalo: entry tiến trình trước đã đọc mà chưa xong (XPENDING + XCLAIM), rồi entry chưa ai đọc (`>`), từng lô `batch`. Raw của đúng tenant + tài khoản đi qua `Ingress.replay` (không ghi raw mới), rồi `drain`; mọi entry khác (tài khoản khác, event đã chuẩn hóa) chỉ XACK, không diễn giải. Khôi phục không phụ thuộc lịch sử Zalo.
- Mỗi lần khôi phục replay một entry tính một lần thử (marker bền, đếm ngay trước replay; lỗi xảy ra trước đó không tính). Quá `maxAttempts` (mặc định 5) thì entry bị đỗ, không mất: rejection `replay_exhausted` mang raw ref trong `zalo:events:dead`, XACK chỉ trong group gateway; raw vẫn nằm trong `zalo:events` để chạy lại (công cụ chạy lại: việc tiếp theo). Entry bị từ chối được XACK khi rejection đã ghi bền, nên khởi động lại không ghi rejection mới. Raw của tài khoản mình bị hỏng (thiếu `append_id`) không bị XACK lặng lẽ: ghi rejection `schema_mismatch` (nối bằng `raw_id`), báo `onError`, rồi mới XACK.
- Sau đó `start()` đọc đuôi group (thăm dò `pollMs`, không BLOCK trên kết nối của writer) để raw sống nằm trong PEL; `complete` (là `onComplete` của Ingress) XACK khi entry xong, kể cả khi completion tới trước lần đọc. Không bỏ entry chưa xong hay completion nào: đủ `maxTracked` entry chưa xong thì ngừng đọc, trừ khi completion chờ đọc cũng đầy. `stop()` chờ entry khôi phục đang chạy và tail, đọc tới cuối, chờ XACK; `recover()` bị stop thì reject `invalid_state`. Mất group (NOGROUP) thì tạo lại ngay trước entry chưa xong cũ nhất đã đọc (mốc ban đầu lấy từ last-delivered-id của group), entry đã xong bị đọc lại thì XACK; lỗi đọc kéo dài `readFailureMs` (60 s) thì `onFatal`.
- Chi phí stream dùng chung (S0, ít tài khoản mỗi server): mỗi tiến trình con đọc và XACK mọi entry của mọi tài khoản (O(số tài khoản × lưu lượng)); tài khoản mới hoặc nghỉ lâu (group đã có) đọc hết phần stream còn giữ, từng lô 100, trước khi mở phiên. Tách stream theo tài khoản là việc tiếp theo.
