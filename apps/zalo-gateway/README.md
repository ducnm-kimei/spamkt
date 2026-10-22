# zalo-gateway

Service riêng chạy zca-js (ADR 0001). Hướng dẫn chạy và kiểm thử với tài khoản thử nghiệm sẽ bổ sung khi nối adapter (S0-10g8/g9).

## Ingress: listener → `zalo:events` (`src/channel/ingest.ts`)

- Mỗi lời gọi là một lệnh trong một hàng FIFO có giới hạn (`maxCommands`); đầy là lỗi dính (`ingest_overloaded`), tiến trình con thoát và lấy bù lại.
- Raw ghi bền trước khi đọc giờ nhận, chuẩn hóa hay ghép echo. Mọi lần ghi qua `writer.admit` (chờ chỗ theo FIFO, không thăm dò, không bộ đệm riêng).
- `onComplete` là ack từng entry (XACK, g7), không phải con trỏ: entry xong không theo thứ tự. `history`/`history([])`/`drain` là rào: chờ mọi entry trước nó ghi bền, xả echo đang giữ (tạm `other_device`, lõi nâng lại).

**Bộ nhớ:** lệnh trong hàng (≤ `maxCommands`) + output đang ghi (≤ `outputWindow`) + context trong correlator (≤ `maxEntries`) + các khoảng hoàn tất gọn + job/waiter của writer. Ngoài ra là chính mảng `old_messages` mà zca-js đã dựng sẵn: ingress không chép nó, nhưng giữ nó tới khi xử lý xong, nên tổng heap tỉ lệ với kích thước lô. g8/g9 phải giới hạn kích thước trang lịch sử (hoặc spool bền) nếu cần trần tuyệt đối.

**Ghi lặp lịch sử:** mỗi item zca-js giao đều được lưu raw trước khi diễn giải, nên trả lời dò sống bằng cả lịch sử gần đây tốn 2 XADD mỗi item mỗi lần (đo trong test: 3 item × 2 lần = 12 entry; dò rỗng = 0). Ingress không khử trùng (cache cục bộ không an toàn); lõi khử trùng theo `(channel_account_id, zalo_msg_id)`. g8/g9 dùng mốc lịch sử tăng dần nếu zca-js có, nếu không thì đo chi phí này.

**Độ trễ:** một hàng FIFO nghiêm ngặt: mỗi item tốn một vòng XADD raw nối tiếp; output đi song song trong cửa sổ. Tin trực tiếp đứng sau một lô lấy bù N item chờ khoảng N × độ trễ XADD; khi Redis lỗi, chờ tới hạn của writer (`admissionTimeoutMs`, mặc định 52 s) rồi lỗi dính. Mục tiêu < 2 s p95 chỉ đúng khi lô lấy bù nhỏ và Redis khỏe; p95 thật đo ở dashboard khi có adapter + worker.

**Chưa có (S0-10g6d):** thông báo gửi (`sendStarted`…, `sweep`), chặn kẹt hàng lệnh, sự kiện phụ (reaction, seen…). Tới lúc đó mọi chờ của pump bị chặn bởi hạn admission/retry của writer.
